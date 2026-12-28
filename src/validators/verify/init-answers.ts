import * as path from 'node:path';
import { BOOLEAN_FALSE_VALUES, BOOLEAN_TRUE_VALUES, DEFAULT_SOURCE_OF_TRUTH } from '../../core/constants';
import { pathExists, readTextFile } from '../../core/filesystem';
import { isPathInsideRoot } from '../../core/paths';
import { isPlainRecord } from '../../core/records';
import { getCanonicalEntrypoint } from '../workspace-layout';

interface VerifyInitAnswersResult {
    violations: string[];
    assistantLanguage: string | null;
    assistantBrevity: string | null;
    enforceNoAutoCommit: boolean;
    claudeOrchestratorFullAccess: boolean;
    tokenEconomyEnabled: boolean;
    providerMinimalism: boolean;
    activeAgentFiles: string[];
}

type InitAnswersArtifact = { violation: string } | { violation: null; resolvedPath: string; answers: unknown };

export function parseBooleanLike(value: unknown, defaultValue: boolean): boolean {
    if (value === null || value === undefined) return defaultValue;
    if (typeof value === 'boolean') return value;
    const normalized = String(value).trim().toLowerCase();
    if (BOOLEAN_TRUE_VALUES.includes(normalized)) return true;
    if (BOOLEAN_FALSE_VALUES.includes(normalized)) return false;
    return defaultValue;
}

function readInitAnswersArtifact(targetRoot: string, initAnswersPath: string): InitAnswersArtifact {
    let resolvedPath = '';
    try {
        let candidate = String(initAnswersPath || '').trim();
        if (!path.isAbsolute(candidate)) {
            candidate = path.join(targetRoot, candidate);
        }
        resolvedPath = path.resolve(candidate);
        if (!isPathInsideRoot(targetRoot, resolvedPath)) {
            return { violation: `InitAnswersPath must resolve inside TargetRoot '${targetRoot}'. Resolved path: ${resolvedPath}` };
        }
    } catch (err: unknown) {
        return { violation: err instanceof Error ? err.message : String(err) };
    }

    if (!pathExists(resolvedPath)) {
        return { violation: 'Init answers artifact missing: ' + resolvedPath };
    }

    let raw: string;
    try {
        raw = readTextFile(resolvedPath);
    } catch {
        return { violation: `Cannot read init answers artifact: ${resolvedPath}` };
    }

    if (!raw.trim()) {
        return { violation: `Init answers artifact is empty: ${resolvedPath}` };
    }

    try {
        return { violation: null, resolvedPath, answers: JSON.parse(raw) };
    } catch {
        return { violation: `Init answers artifact is not valid JSON: ${resolvedPath}` };
    }
}

function getAnswer(answers: unknown, key: string): string | undefined {
    if (!isPlainRecord(answers)) return undefined;
    return answers[key] !== undefined ? String(answers[key]) : undefined;
}

function detectAnswerViolations(answers: unknown, resolvedPath: string, sourceOfTruth: string): string[] {
    const violations: string[] = [];
    const assistantLanguage = getAnswer(answers, 'AssistantLanguage');
    if (!assistantLanguage || !assistantLanguage.trim()) {
        violations.push(`Init answers artifact missing AssistantLanguage: ${resolvedPath}`);
    }

    const assistantBrevity = getAnswer(answers, 'AssistantBrevity');
    if (!assistantBrevity || !assistantBrevity.trim()) {
        violations.push(`Init answers artifact missing AssistantBrevity: ${resolvedPath}`);
    } else {
        const normalizedBrevity = assistantBrevity.trim().toLowerCase();
        if (normalizedBrevity !== 'concise' && normalizedBrevity !== 'detailed') {
            violations.push(`Init answers artifact has unsupported AssistantBrevity '${normalizedBrevity}'. Allowed values: concise, detailed.`);
        }
    }

    const artifactSourceOfTruth = getAnswer(answers, 'SourceOfTruth')
        ?? (getAnswer(answers, 'ActiveAgentFiles') == null ? DEFAULT_SOURCE_OF_TRUTH : null);
    if (!artifactSourceOfTruth || !artifactSourceOfTruth.trim()) {
        violations.push(`Init answers artifact missing SourceOfTruth: ${resolvedPath}`);
    } else {
        const artifactSourceKey = artifactSourceOfTruth.trim().toUpperCase().replace(/\s+/g, '');
        const expectedSourceKey = sourceOfTruth.trim().toUpperCase().replace(/\s+/g, '');
        if (artifactSourceKey !== expectedSourceKey) {
            violations.push(`Init answers SourceOfTruth '${artifactSourceOfTruth.trim()}' does not match verification SourceOfTruth '${sourceOfTruth}'.`);
        }
    }
    return violations;
}

/** An empty list falls back to the entrypoint of the verified source of truth. */
function resolveActiveAgentFiles(answers: unknown, sourceOfTruth: string): string[] {
    const activeAgentFiles = (getAnswer(answers, 'ActiveAgentFiles') ?? '')
        .split(/[;,]/g)
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
    const canonicalEntrypoint = getCanonicalEntrypoint(sourceOfTruth);
    return activeAgentFiles.length === 0 && canonicalEntrypoint ? [canonicalEntrypoint] : activeAgentFiles;
}

export function readVerifyInitAnswers(targetRoot: string, initAnswersPath: string, sourceOfTruth: string): VerifyInitAnswersResult {
    const artifact = readInitAnswersArtifact(targetRoot, initAnswersPath);
    if (artifact.violation !== null) {
        return {
            violations: [artifact.violation],
            assistantLanguage: null,
            assistantBrevity: null,
            enforceNoAutoCommit: false,
            claudeOrchestratorFullAccess: false,
            tokenEconomyEnabled: true,
            providerMinimalism: true,
            activeAgentFiles: []
        };
    }

    const { answers, resolvedPath } = artifact;
    const assistantLanguage = getAnswer(answers, 'AssistantLanguage');
    const assistantBrevity = getAnswer(answers, 'AssistantBrevity');
    return {
        violations: detectAnswerViolations(answers, resolvedPath, sourceOfTruth),
        assistantLanguage: assistantLanguage ? assistantLanguage.trim() : null,
        assistantBrevity: assistantBrevity ? assistantBrevity.trim().toLowerCase() : null,
        enforceNoAutoCommit: parseBooleanLike(getAnswer(answers, 'EnforceNoAutoCommit'), false),
        claudeOrchestratorFullAccess: parseBooleanLike(getAnswer(answers, 'ClaudeOrchestratorFullAccess'), false),
        tokenEconomyEnabled: parseBooleanLike(getAnswer(answers, 'TokenEconomyEnabled'), true),
        providerMinimalism: parseBooleanLike(getAnswer(answers, 'ProviderMinimalism'), true),
        activeAgentFiles: resolveActiveAgentFiles(answers, sourceOfTruth)
    };
}
