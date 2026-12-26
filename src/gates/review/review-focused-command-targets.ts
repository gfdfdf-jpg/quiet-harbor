import * as fs from 'node:fs';
import * as path from 'node:path';

import { isContainedFocusedTarget } from './missing-focused-validation-marker';
import { getFocusedCommandTokens, getFocusedRunnerTokenIndexes, normalizeFocusedTargetPath, parseFocusedCommandOptions,
    REVIEWER_GENERIC_RUNTIME_PATTERN } from './review-focused-command-invocation';
import { parseMavenFocusedCommand, resolveMavenFocusedTargets } from './review-focused-command-maven';

const REVIEWER_GENERIC_FOCUSED_COMMAND_TOKEN_PATTERN =
    /^(?:node(?:\.exe)?|deno|bun|python(?:3)?|pytest|ruby|perl|php|tsx|ts-node|npx|npm(?:\.cmd|\.exe)?|pnpm|yarn|mvnw?|gradlew?|dotnet|go|cargo|make|just|mix|swift|dart|flutter|zig|lein|stack|cabal|rebar3|bundle|poetry|pipenv|java|openssl|spectral|ajv|eslint|tsc|vitest|jest|mocha|ava|tap|rspec|phpunit|pest|bats|prove|busted|playwright|cypress|hyperfine|powershell|pwsh|bash|sh|zsh|run|exec|test|tests|spec|check|lint|validate|validation|verify|audit|bench|build)$/iu;
const REVIEWER_FOCUSED_FILE_TARGET_PATTERN =
    /(?:^|\/)[^/]+\.[a-z0-9][a-z0-9._-]*(?:(?:::|#).*)?$/iu;
const REVIEWER_EXTENSIONLESS_FILE_TARGET_PATTERN =
    /(?:^|\/)(?:Brewfile|Dockerfile|Gemfile|Jenkinsfile|Justfile|LICENSE|Makefile|NOTICE|Procfile|Rakefile|Vagrantfile)$/iu;

function isPathInsideFocusedRepository(repoRoot: string, candidatePath: string): boolean {
    const relativePath = path.relative(repoRoot, candidatePath);
    return relativePath !== '..'
        && !relativePath.startsWith(`..${path.sep}`)
        && !path.isAbsolute(relativePath);
}

function isExistingFocusedTargetFile(token: string, repoRoot?: string): boolean {
    if (!repoRoot) {
        return false;
    }
    try {
        const realRepoRoot = fs.realpathSync(repoRoot);
        const candidatePath = path.resolve(realRepoRoot, token);
        if (!isPathInsideFocusedRepository(realRepoRoot, candidatePath)) {
            return false;
        }
        const candidateStats = fs.lstatSync(candidatePath);
        return candidateStats.isFile()
            && !candidateStats.isSymbolicLink()
            && isPathInsideFocusedRepository(realRepoRoot, fs.realpathSync(candidatePath));
    } catch {
        return false;
    }
}

function isConcreteFocusedTargetToken(token: string, repoRoot?: string): boolean {
    const normalizedToken = normalizeFocusedTargetPath(token);
    if (
        !normalizedToken
        || normalizedToken === '.'
        || normalizedToken === '...'
        || normalizedToken === '--'
        || normalizedToken.startsWith('-')
        || /[*?\[\]{}$%]/u.test(normalizedToken)
        || normalizedToken.startsWith('~')
        || normalizedToken.startsWith('@')
        || REVIEWER_GENERIC_FOCUSED_COMMAND_TOKEN_PATTERN.test(normalizedToken)
    ) {
        return false;
    }
    if (!isContainedFocusedTarget(normalizedToken)) {
        return false;
    }
    if (repoRoot) {
        return isExistingFocusedTargetFile(normalizedToken, repoRoot);
    }
    return REVIEWER_FOCUSED_FILE_TARGET_PATTERN.test(normalizedToken)
        || REVIEWER_EXTENSIONLESS_FILE_TARGET_PATTERN.test(normalizedToken);
}

interface FocusedCommandTargetParseResult {
    targets: string[];
    invalidPositionalTokens: string[];
}

export function parseFocusedCommandTargets(command: string, repoRoot?: string): FocusedCommandTargetParseResult {
    const tokens = getFocusedCommandTokens(command);
    const mavenCommand = parseMavenFocusedCommand(tokens);
    if (mavenCommand) return {
        targets: resolveMavenFocusedTargets(mavenCommand, repoRoot, isContainedFocusedTarget),
        invalidPositionalTokens: mavenCommand.unsafeReason ? tokens.slice(1) : []
    };
    const options = parseFocusedCommandOptions(tokens);
    const consumedIndexes = new Set(options.consumedIndexes);
    const optionTerminatorIndex = options.terminatorIndex;
    const positionalBoundaryIndex = options.positionalBoundaryIndex;
    const runnerTokens = optionTerminatorIndex >= 0 ? tokens.slice(0, optionTerminatorIndex) : tokens;
    const runnerInput = REVIEWER_GENERIC_RUNTIME_PATTERN.test(tokens[0] || '') ? tokens : runnerTokens;
    for (const index of getFocusedRunnerTokenIndexes(runnerInput)) {
        consumedIndexes.add(index);
    }
    const positionalTokens = tokens.filter((token, index) => (
        !consumedIndexes.has(index)
        && index !== optionTerminatorIndex
        && ((positionalBoundaryIndex >= 0 && index > positionalBoundaryIndex)
            || (token !== '--' && !token.startsWith('-')))
    ));
    return {
        targets: positionalTokens
            .filter((token) => isConcreteFocusedTargetToken(token, repoRoot))
            .map(normalizeFocusedTargetPath),
        invalidPositionalTokens: positionalTokens.filter((token) => !isConcreteFocusedTargetToken(token, repoRoot))
    };
}
