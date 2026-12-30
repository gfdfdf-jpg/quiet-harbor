import * as fs from 'node:fs';
import * as path from 'node:path';
import { captureIntermediateSelection, type IntermediateSelection } from '../../../../core/intermediate-selected-cases';
import { isPlainRecord } from '../../../../core/records';
import { readTaskQueueEntries } from '../../../../core/task-queue-read';
import { inspectValidationCommand, type ValidationCommandDescriptor } from '../../../../core/validation-command-contract';
import { parseValidationReportArguments } from '../../../../core/validation-report-contract';
import { isFocusedIntermediateCommand } from '../../../../gates/shared/focused-intermediate-command-grammar';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { hasTestFirstExpectedRedDeclaration } from '../../../../gates/test-first/test-first-declaration';
import { splitCommandLine } from '../../../gate-cli/gates-subprocess';
import { buildNextStepRecoveryCommand } from '../compile/compile-flow-shared-evidence';
import { changedTaskTestCandidates, getCurrentIntermediateTestTargets, isLiteralIntermediateInvocation,
    observeNativeIntermediateScope } from './intermediate-command-scope';

const ALLOWED_COMMAND_SOURCES = ['node-test', 'targeted-test', 'typecheck', 'validation'] as const;
const DEFAULT_TIMEOUT_MS = 120_000;

export type IntermediateCommandSource = (typeof ALLOWED_COMMAND_SOURCES)[number];

export interface RunIntermediateCommandOptions {
    groups?: unknown;
    taskId?: unknown;
    recipeId?: unknown;
    command?: unknown;
    commandSource?: unknown;
    selectedCases?: unknown;
    reportFiles?: unknown;
    artifactPath?: unknown;
    outputPath?: unknown;
    timeoutMs?: unknown;
    preflightPath?: unknown;
    preflightSha256?: unknown;
    coverageContractSha256?: unknown;
    expectFailure?: unknown;
    signal?: AbortSignal;
    repoRoot?: unknown;
    eventsRoot?: unknown;
}

function normalizeRequiredString(value: unknown, fieldName: string): string {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new Error(`${fieldName} is required.`);
    }
    return value.trim();
}

export function normalizeOptionalString(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function normalizeOptionalSha256(value: unknown, fieldName: string): string | undefined {
    const normalized = normalizeOptionalString(value);
    if (!normalized) {
        return undefined;
    }
    const lower = normalized.toLowerCase();
    if (!/^[0-9a-f]{64}$/u.test(lower)) {
        throw new Error(`${fieldName} must be a 64-character lowercase or uppercase SHA-256 hex string.`);
    }
    return lower;
}

function normalizeTimeoutMs(value: unknown): number {
    if (typeof value === 'undefined') {
        return DEFAULT_TIMEOUT_MS;
    }
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error('--timeout-ms must be a positive number.');
    }
    return Math.trunc(parsed);
}

function normalizeCommandSource(value: unknown): IntermediateCommandSource {
    const commandSource = normalizeRequiredString(value, '--command-source');
    if (!ALLOWED_COMMAND_SOURCES.includes(commandSource as IntermediateCommandSource)) {
        throw new Error(`--command-source must be one of: ${ALLOWED_COMMAND_SOURCES.join(', ')}.`);
    }
    return commandSource as IntermediateCommandSource;
}

function normalizeBoolean(value: unknown): boolean {
    return value === true || String(value || '').trim().toLowerCase() === 'true';
}

function basenameLower(token: string): string {
    return path.basename(token).toLowerCase();
}

function isBareCommandToken(token: string): boolean {
    return token === path.basename(token) && !token.includes('/') && !token.includes('\\');
}

function isNpmToken(token: string): boolean {
    return isBareCommandToken(token) && ['npm', 'npm.cmd', 'npm.exe'].includes(basenameLower(token));
}

function isAllowedIntermediateCommand(command: string, commandSource: IntermediateCommandSource): boolean {
    const tokens = splitCommandLine(command);
    if (tokens.length === 0) {
        return false;
    }
    if (commandSource === 'node-test' || commandSource === 'targeted-test') {
        return isFocusedIntermediateCommand(commandSource, tokens);
    }
    const [, ...args] = tokens;
    if (commandSource === 'typecheck') {
        return isNpmToken(tokens[0]) && args[0] === 'run' && args[1] === 'typecheck';
    }
    if (commandSource === 'validation') {
        return isNpmToken(tokens[0]) && args[0] === 'run' && /^validate(?::|-|$)/.test(args[1] ?? '');
    }
    return false;
}

interface ExpectedFailurePreflightBinding {
    preflightSha256: string;
    testScopeSha256: string;
}

function readExpectedFailurePreflightBinding(options: {
    repoRoot: string;
    taskId: string;
    command: string;
    commandSource: IntermediateCommandSource;
    preflightPath?: string;
    requestedPreflightSha256?: string;
    selectedCases?: unknown;
}): ExpectedFailurePreflightBinding {
    if (options.commandSource !== 'node-test' && options.commandSource !== 'targeted-test') {
        throw new Error('--expect-failure is allowed only for node-test or targeted-test commands.');
    }
    if (!options.preflightPath) {
        throw new Error('--expect-failure requires --preflight-path.');
    }
    const reviewsRoot = gateHelpers.joinOrchestratorPath(options.repoRoot, path.join('runtime', 'reviews'));
    if (!gateHelpers.isPathRealpathInsideRoot(options.preflightPath, reviewsRoot)) {
        throw new Error('--expect-failure preflight must be a regular artifact inside the Garda reviews root.');
    }
    let preflight: Record<string, unknown>;
    try {
        const parsed = JSON.parse(fs.readFileSync(options.preflightPath, 'utf8')) as unknown;
        if (!isPlainRecord(parsed)) {
            throw new Error('not an object');
        }
        preflight = parsed;
    } catch {
        throw new Error('--expect-failure preflight must be a readable JSON object.');
    }
    if (String(preflight.task_id || '').trim() !== options.taskId) {
        throw new Error('--expect-failure preflight task_id must match --task-id.');
    }
    const taskEntry = readTaskQueueEntries(options.repoRoot).get(options.taskId);
    if (!hasTestFirstExpectedRedDeclaration(taskEntry)) {
        throw new Error('--expect-failure requires the exact TASK.md Notes marker "Test-first: expected-red".');
    }
    const changedFiles = new Set(
        (Array.isArray(preflight.changed_files) ? preflight.changed_files : [])
            .map((entry) => gateHelpers.normalizePath(String(entry || '').trim()).replace(/^\.\//u, ''))
            .filter(Boolean)
    );
    const admission = inspectValidationCommand(options.command, 'test');
    const selection = admission.descriptor
        ? captureIntermediateSelection(options.repoRoot, admission.descriptor, options.selectedCases,
            changedTaskTestCandidates(options.repoRoot, preflight, [...changedFiles])) : undefined;
    const focusedTestPaths = getCurrentIntermediateTestTargets(
        options.repoRoot, options.command,
        [...changedFiles], selection
    );
    if (focusedTestPaths.length === 0) {
        throw new Error('--expect-failure command must name a concrete changed test from the current preflight scope.');
    }
    const actualPreflightSha256 = gateHelpers.fileSha256(options.preflightPath);
    if (!actualPreflightSha256) {
        throw new Error('Unable to hash --expect-failure preflight evidence.');
    }
    if (
        options.requestedPreflightSha256
        && options.requestedPreflightSha256 !== actualPreflightSha256
    ) {
        throw new Error('--preflight-sha256 does not match the current --expect-failure preflight artifact.');
    }
    const metrics = isPlainRecord(preflight.metrics) ? preflight.metrics : {};
    const testScopeSha256 = String(metrics.scope_content_sha256 || metrics.scope_sha256 || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/u.test(testScopeSha256)) {
        throw new Error('--expect-failure preflight is missing a valid current scope SHA-256 binding.');
    }
    return {
        preflightSha256: actualPreflightSha256,
        testScopeSha256
    };
}

export interface IntermediateCommandRequest {
    repoRoot: string;
    taskId: string;
    command: string;
    commandSource: IntermediateCommandSource;
    reportFiles: ReturnType<typeof parseValidationReportArguments>;
    timeoutMs: number;
    preflightPath?: string;
    preflightSha256?: string;
    coverageContractSha256?: string;
    expectFailure: boolean;
    /** The scope a requested RED must be observed in. */
    testScopeSha256?: string;
}

export function readIntermediateCommandRequest(options: RunIntermediateCommandOptions): IntermediateCommandRequest {
    const repoRoot = path.resolve(normalizeOptionalString(options.repoRoot) ?? process.cwd());
    const taskId = normalizeRequiredString(options.taskId, '--task-id');
    const command = normalizeRequiredString(options.command, '--command');
    const commandSource = normalizeCommandSource(options.commandSource);
    const reportFiles = parseValidationReportArguments(options.reportFiles);
    const timeoutMs = normalizeTimeoutMs(options.timeoutMs);
    const preflightPathInput = normalizeOptionalString(options.preflightPath);
    const preflightPath = preflightPathInput ? path.resolve(repoRoot, preflightPathInput) : undefined;
    const requestedPreflightSha256 = normalizeOptionalSha256(options.preflightSha256, '--preflight-sha256');
    const expectFailure = normalizeBoolean(options.expectFailure);
    const expectedFailureBinding = expectFailure
        ? readExpectedFailurePreflightBinding({
            repoRoot,
            taskId,
            command,
            commandSource,
            preflightPath,
            requestedPreflightSha256,
            selectedCases: options.selectedCases
        })
        : null;
    const preflightSha256 = expectedFailureBinding?.preflightSha256
        ?? requestedPreflightSha256
        ?? (preflightPath ? gateHelpers.fileSha256(preflightPath) ?? undefined : undefined);
    const coverageContractSha256 = normalizeOptionalSha256(options.coverageContractSha256, '--coverage-contract-sha256');
    return { repoRoot, taskId, command, commandSource, reportFiles, timeoutMs, preflightPath, preflightSha256,
        coverageContractSha256, expectFailure, testScopeSha256: expectedFailureBinding?.testScopeSha256 };
}

export interface AdmittedIntermediateCommand {
    descriptor: ValidationCommandDescriptor;
    purpose: 'test' | 'compile' | 'validation';
    nativeScope: ReturnType<typeof observeNativeIntermediateScope>;
    /** Captured only inside an authenticated native scope. */
    selection: IntermediateSelection | null;
}

/** The refusal continues with the recovery command, so the cause has to end its own sentence. */
function describeScopeError(scopeError: string | null): string {
    if (scopeError === 'Validation preflight scope binding changed') {
        return "The task's files changed after the last classification.";
    }
    const cause = scopeError || 'The supplied preflight could not be authenticated.';
    return /[.!?]$/u.test(cause) ? cause : `${cause}.`;
}

function describeMissingNativeScope(
    { repoRoot, taskId, commandSource, preflightPath }: IntermediateCommandRequest,
    scopeError: string | null,
    descriptor: ValidationCommandDescriptor
): string {
    const message = `This command requires a current preflight for --command-source ${commandSource}. `
        + (preflightPath
            ? `${describeScopeError(scopeError)} `
            : 'No --preflight-path was supplied. ')
        + `Run ${buildNextStepRecoveryCommand(repoRoot, taskId)}, follow the Navigator and retry with --preflight-path "<current-preflight>".`;
    const invocation = descriptor.invocations[0];
    return invocation?.argv.includes('--test') && /^node(?:\.exe)?$/iu.test(invocation.executable)
        && invocation.argv.some(token => /^--test-name-pattern(?:=|$)/u.test(token))
        ? message + ' Keep --test-name-pattern with a current preflight. For an unfiltered Node test file, use --command-source node-test --command "node --test <test-file>".'
        : message;
}

/** Admits one literal command into its authenticated native scope, or names the reason it is refused before running. */
export function admitIntermediateCommand(
    request: IntermediateCommandRequest,
    selectedCases: unknown
): AdmittedIntermediateCommand | { refusal: string } {
    const { repoRoot, taskId, command, commandSource, preflightPath } = request;
    const nativeScope = observeNativeIntermediateScope(repoRoot, taskId, preflightPath);
    if (request.expectFailure && (!nativeScope.scope_content_sha256
        || nativeScope.scope_content_sha256 !== request.testScopeSha256)) {
        return { refusal: nativeScope.error || 'Expected-red requires the current authenticated native test scope.' };
    }
    if (nativeScope.preflight_sha256 && request.preflightSha256 !== nativeScope.preflight_sha256) {
        return { refusal: 'Requested preflight digest differs from the observed native document.' };
    }
    const conventionalInvocation = isAllowedIntermediateCommand(command, commandSource);
    const purpose = commandSource === 'targeted-test' || commandSource === 'node-test' ? 'test'
        : commandSource === 'typecheck' ? 'compile' : 'validation';
    const { supported, descriptor, violation } = inspectValidationCommand(command, purpose);
    if (!supported || !descriptor || !conventionalInvocation && (!nativeScope.scope_content_sha256
        || !isLiteralIntermediateInvocation(command))) {
        return { refusal: supported && descriptor && !nativeScope.scope_content_sha256
            ? describeMissingNativeScope(request, nativeScope.error, descriptor)
            : violation || 'Use one literal project command without shell operators, redirection or environment assignments.' };
    }
    if ((selectedCases !== undefined || request.reportFiles.length > 0) && !nativeScope.scope_content_sha256)
        return { refusal: 'Selected cases and report files require the current authenticated native preflight.' };
    const selection = nativeScope.scope_content_sha256
        ? captureIntermediateSelection(repoRoot, descriptor, selectedCases, changedTaskTestCandidates(repoRoot,
            JSON.parse(fs.readFileSync(preflightPath!, 'utf8')) as Record<string, unknown>, nativeScope.changed_files)) : null;
    return { descriptor, purpose, nativeScope, selection };
}
