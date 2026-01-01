import * as path from 'node:path';

import { isContainedFocusedTarget } from './missing-focused-validation-marker';
import { findNextFocusedCommandToken, getFocusedCommandTokens, getFocusedNodeLoaderOperands, getFocusedRuntimeInvocation,
    normalizeFocusedOptionName, normalizeFocusedTargetPath, parseFocusedCommandOptions, REVIEWER_DIRECT_TEST_TARGET_PATTERN,
    REVIEWER_NODE_LOADER_MODULE_PATTERN, REVIEWER_PACKAGE_EXEC_WRAPPER_PATTERN, REVIEWER_PACKAGE_MANAGER_PATTERN,
    type FocusedCommandOptionParseResult, type FocusedNodeLoaderOperand } from './review-focused-command-invocation';
import { parseMavenFocusedCommand } from './review-focused-command-maven';
import { parseFocusedCommandSyntax } from './review-focused-command-tokenizer';

import {
    hasReviewerInlineInterpreterOption,
    REVIEWER_INLINE_INTERPRETER_COMMAND_PATTERN,
    REVIEWER_INLINE_INTERPRETER_REASON
} from './reviewer-focused-validation-policy';

const REVIEWER_FOCUSED_SCOPE_ESCAPE_PATTERN = /(?:^|[/\\])\.\.(?:[/\\]|$)|(?:^|[\s"'=])[a-z]:|(?:^|[\s"'=])\/(?!\/)/iu;
const REVIEWER_UNSAFE_FOCUSED_COMMAND_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string; unquotedOnly?: boolean }> = [
    {
        pattern: /^\s*(?:(?:curl|wget|ssh|scp|sftp|ftp|telnet|nc|netcat|invoke-webrequest|invoke-restmethod|iwr|irm)\b|git\s+(?:clone|fetch|pull|push)\b|(?:npm|pnpm|yarn|bun)\s+(?:install|add|update|publish)\b|pip\s+install\b)/iu,
        reason: 'access network services or install/publish dependencies',
    },
    {
        pattern: /^\s*(?:(?:rm|del|erase|cp|mv|tee|touch|mkdir|md|set-content|add-content|out-file|new-item|remove-item|copy-item|move-item|apply_patch)\b|git\s+(?:add|commit|checkout|switch|reset|restore|clean|stash)\b|sed\s+-i\b)|\brequire\([^)]*(?:node:)?fs[^)]*\)\s*\.\s*(?:promises\s*\.\s*)?(?:writefile|writefilesync|appendfile|appendfilesync|mkdir|mkdirsync|unlink|unlinksync|rm|rmsync|rename|renamesync)\b|(?<![=<>-])>{1,2}(?![=&])/iu,
        reason: 'mutate source, control, or handoff artifacts',
    },
    {
        pattern: /(?:^|\s)(?:--fix|--write|--update|--update-snapshot|--update-snapshots|--updatesnapshot|--snapshot-update|--accept|--bless|--rewrite|--overwrite)(?:=|\s|$)|(?:^|\s)-(?:u|w)(?=\s|$)/iu,
        reason: 'use validation-runner flags that may mutate source files or snapshots'
    },
    {
        pattern: /^\s*(?:(?:npx|bunx)\b|(?:npm|pnpm|yarn|bun)\s+(?:exec|dlx|x)\b)/iu,
        reason: 'use package-execution wrappers that may fetch dependencies implicitly'
    },
    {
        pattern: REVIEWER_FOCUSED_SCOPE_ESCAPE_PATTERN,
        reason: 'escape authenticated repository scope with absolute or traversal paths'
    },
    {
        pattern: REVIEWER_INLINE_INTERPRETER_COMMAND_PATTERN,
        reason: REVIEWER_INLINE_INTERPRETER_REASON
    },
    {
        pattern: /\$\(|`/u,
        reason: 'run shell command substitutions inside a focused validation attempt'
    },
    {
        pattern: /\$[\p{L}\p{N}_{?@*#!$-]|%[^%\r\n]*%|%[0-9*~]/iu,
        reason: 'use shell variable, brace, bracket, or home expansions inside a focused validation attempt'
    },
    {
        pattern: /\{[^}]*\}|\[[^\]]*\]|(?:^|\s)~(?:[/\\]|\s|$)/iu,
        reason: 'use shell variable, brace, bracket, or home expansions inside a focused validation attempt',
        unquotedOnly: true
    },
    {
        pattern: /![a-z_][a-z0-9_]*!/iu,
        reason: 'use shell redirection, process expansion, escaping, or response-file expansion inside a focused validation attempt'
    },
    {
        pattern: /[<>^]/iu,
        reason: 'use shell redirection, process expansion, escaping, or response-file expansion inside a focused validation attempt',
        unquotedOnly: true
    },
    {
        pattern: /^\s*(?:(?:npm(?:\.cmd|\.exe)?|pnpm|yarn|bun)(?:\s+-\S+)*\s+(?:run\s+)?(?:build|test|check|lint)(?:\s+-\S+)*|(?:mvnw?|gradlew?|dotnet)\s+(?:build|test)|pytest)\s*$/iu,
        reason: 'run a broad build, full suite, or gate-owned validation command'
    },
    {
        pattern: /^\s*node(?:\.exe)?\s+(?:--test|scripts[/\\]node-foundation[/\\]build-scripts\.cjs\s+test\.js)\s*$/iu,
        reason: 'run a broad build, full suite, or gate-owned validation command'
    },
    {
        pattern: /^\s*(?:(?:nohup|start|start-process|start-job|systemctl|service)\b|docker(?:\s+compose)?\s+up\b)|&\s*$/iu,
        reason: 'start background processes or services'
    },
    {
        pattern: /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u,
        reason: 'use ambiguous shell control characters'
    },
    {
        pattern: /[\u2018\u2019\u201c\u201d]/u,
        reason: 'use ambiguous typographic shell quotes'
    },
    {
        pattern: /[\r\n]/u,
        reason: 'chain or pipe multiple commands in one focused validation attempt'
    }
];
const REVIEWER_MUTATING_FOCUSED_OPTION_NAMES = new Set([
    '--accept', '--bless', '--fix', '--overwrite', '--rewrite', '--snapshot-update', '--update',
    '--update-snapshot', '--update-snapshots', '--updatesnapshot', '--write', '-u', '-w'
]);
const REVIEWER_OUTPUT_FOCUSED_OPTION_NAMES = new Set([
    '--coverage', '--coverage-directory', '--coveragedirectory', '--emitdeclarationonly', '--junitxml',
    '--output', '--output-file', '--outputfile', '--reporter-output', '--test-reporter-destination', '-o'
]);
const REVIEWER_INTERACTIVE_FOCUSED_OPTION_NAMES = new Set([
    '--debug', '--inspect', '--inspect-brk', '--open', '--serve', '--ui', '--watch', '--watch-all', '--watchall'
]);
const REVIEWER_SAFE_FOCUSED_OPTION_NAMES = new Set([
    '--', '--bail', '--color', '--filter', '--grep', '--match', '--maxworkers', '--no-cache', '--no-color',
    '--no-warnings', '--noemit', '--pattern', '--pretty', '--run', '--runinband', '--silent', '--test',
    '--test-name-pattern', '--test-only', '--testnamepattern', '--threads', '--verbose', '-g', '-k', '-m', '-p', '-t'
]);

function focusedCommandTokenBasename(token: string): string {
    return token.replace(/\\/gu, '/').split('/').pop()?.toLowerCase() || '';
}

function reviewerCommandInvokesGarda(command: string): boolean {
    const tokens = getFocusedCommandTokens(command);
    const firstToken = tokens[0] || '';
    const firstBasename = focusedCommandTokenBasename(firstToken);
    if (/^garda(?:\.cmd|\.exe)?$/u.test(firstBasename) || firstBasename === 'garda.js') {
        return true;
    }
    if (/^node(?:\.exe)?$/u.test(firstBasename)) {
        const scriptIndex = parseFocusedCommandOptions(tokens).programIndex;
        return scriptIndex >= 0
            && !getFocusedRuntimeInvocation(tokens).nodeValidationMode
            && focusedCommandTokenBasename(tokens[scriptIndex]) === 'garda.js';
    }
    if (!/^(?:npx|bunx|npm(?:\.cmd|\.exe)?|pnpm|yarn|bun)$/u.test(firstBasename)) {
        return false;
    }
    let packageTargetIndex = findNextFocusedCommandToken(tokens, 1);
    if (packageTargetIndex >= 0 && /^(?:exec|dlx|x)$/iu.test(tokens[packageTargetIndex])) {
        packageTargetIndex = findNextFocusedCommandToken(tokens, packageTargetIndex + 1);
    }
    return packageTargetIndex >= 0
        && /^garda(?:\.cmd|\.exe)?$/u.test(focusedCommandTokenBasename(tokens[packageTargetIndex]));
}

export function getUnsafeFocusedCommandReason(command: string, literalOptionsBound = false): string | null {
    if (reviewerCommandInvokesGarda(command)) return 'invoke Garda navigation, gate, or result commands';
    const syntax = parseFocusedCommandSyntax(command);
    const scopedOperands = getFocusedNodeLoaderOperands(syntax.tokens)
        .filter(({ value }) => value.startsWith('@') && value.includes('/')
            && isContainedFocusedTarget(value) && REVIEWER_NODE_LOADER_MODULE_PATTERN.test(value));
    const scopedIndexes = new Set(scopedOperands.map(({ valueIndex }) => valueIndex));
    const unsafeResponse = syntax.tokens.some((token, index) => /^@/u.test(token) && !scopedIndexes.has(index));
    return REVIEWER_UNSAFE_FOCUSED_COMMAND_PATTERNS.find(({ pattern, unquotedOnly }) => pattern.test(unquotedOnly ? syntax.unquotedText : command))?.reason
        || getUnsafeFocusedCommandShellReason(command, new Set(scopedOperands.map(({ value }) => value)))
        || (unsafeResponse ? 'use shell redirection, process expansion, escaping, or response-file expansion inside a focused validation attempt' : null)
        || syntax.invalidSyntaxReason
        || getUnsafeFocusedCommandTokenReason(command, literalOptionsBound)
        || null;
}

function getUnsafeFocusedCommandShellReason(command: string, scopedLoaders: ReadonlySet<string>): string | null {
    const syntax = parseFocusedCommandSyntax(command);
    const unsafe = REVIEWER_UNSAFE_FOCUSED_COMMAND_PATTERNS.find(({ pattern, unquotedOnly }) =>
        pattern !== REVIEWER_FOCUSED_SCOPE_ESCAPE_PATTERN && pattern.test(unquotedOnly ? syntax.unquotedText : command));
    if (unsafe) return unsafe.reason;
    let quote: string | null = null;
    for (let index = 0; index < command.length; index += 1) {
        const character = command[index];
        // Escaped quotes differ across supported shells; do not guess their boundaries.
        if (character === '\\' && /["']/u.test(command[index + 1] || '')) {
            return 'use ambiguous escaped shell quotes';
        }
        if (character === '!' && (quote !== null || command[index + 1] !== '(')) {
            return 'use shell history or delayed expansions inside a focused validation attempt';
        }
        if (quote !== null) {
            if (character === quote) {
                quote = null;
            }
            continue;
        }
        if (character === '\\' && /[\s.]/u.test(command[index + 1] || '')) {
            return 'use ambiguous unquoted shell escaping';
        }
        if (/\s/u.test(character) && character !== ' ' && character !== '\t') {
            return 'use ambiguous shell whitespace';
        }
        if (character === '~') {
            return 'use unquoted shell home expansions inside a focused validation attempt';
        }
        if (character === '#' || (character === '@' && command[index + 1] !== '('
            && ![...scopedLoaders].some((value) => command.startsWith(value, index)))) {
            return 'use unquoted shell comment or splatting syntax; use shell redirection, process expansion, escaping, or response-file expansion inside a focused validation attempt';
        }
        if (character === '$' && /["']/u.test(command[index + 1] || '')) {
            return 'use shell quoted-string expansions inside a focused validation attempt';
        }
        if (character === '"') {
            quote = character;
        } else if (character === "'") {
            return 'use shell-dependent single quoting without an execution-shell binding';
        } else if (/[;&|]/u.test(character)) {
            return 'chain or pipe multiple commands in one focused validation attempt';
        } else if (/[()*?]/u.test(character)) {
            return 'use unquoted shell wildcard or grouping syntax inside a focused validation attempt';
        }
    }
    return quote === null ? null : 'use unterminated shell quoting';
}

function getUnsafeNodeLoaderReason(tokens: readonly string[], operands: readonly FocusedNodeLoaderOperand[]): string | null {
    if (operands.length === 0) return null;
    const runnerIndex = parseFocusedCommandOptions(tokens).programIndex;
    const runtimeOptions = [...parseFocusedCommandOptions(tokens).optionIndexes]
        .filter((index) => runnerIndex < 0 || index < runnerIndex).map((index) => tokens[index]);
    if (runtimeOptions.includes('--check') || (!runtimeOptions.includes('--test')
        && !REVIEWER_DIRECT_TEST_TARGET_PATTERN.test(tokens[runnerIndex] || ''))) {
        return 'use unrecognized validation-runner options outside a focused Node test';
    }
    return operands.some(({ value }) => !value || !isContainedFocusedTarget(value)
        || !REVIEWER_NODE_LOADER_MODULE_PATTERN.test(value))
        ? 'use Node loader options without a supported repository-relative module operand'
        : null;
}

function isSafeNodeSyntaxCheckToken(
    tokens: readonly string[], optionIndex: number,
    options: FocusedCommandOptionParseResult, programIndex: number
): boolean {
    return /^node(?:\.exe)?$/iu.test(tokens[0] || '')
        && tokens[optionIndex] === '--check'
        && optionIndex > 0
        && ((!options.optionIndexes.has(optionIndex) && options.consumedIndexes.has(optionIndex))
            || (optionIndex < programIndex
                && (options.terminatorIndex < 0 || optionIndex < options.terminatorIndex)));
}

function focusedSideEffectTokens(tokens: readonly string[]): string[] {
    const executable = path.basename(tokens[0] || '').replace(/\.(?:exe|cmd|bat)$/iu, '');
    let argumentIndex = 1;
    while (/^git$/iu.test(executable) && tokens[argumentIndex]?.startsWith('-')) {
        const option = tokens[argumentIndex++];
        if (/^(?:-c|-C|--git-dir|--work-tree|--namespace|--super-prefix|--config-env|--exec-path)$/u.test(option)) argumentIndex++;
    }
    return [executable, ...tokens.slice(argumentIndex)];
}

function getUnsafeFocusedCommandTokenReason(command: string, literalOptionsBound = false): string | null {
    const tokens = getFocusedCommandTokens(command);
    const inspection = focusedSideEffectTokens(tokens);
    const terminator = inspection.indexOf('--');
    const inspectionOptions = inspection.slice(2, terminator < 0 ? undefined : terminator);
    if (/^(?:cat|type|head|tail|more|less|get-content|gc|echo|printf|write-output|write-host)$/iu.test(inspection[0] || '')
        || /^git$/iu.test(inspection[0] || '') && (/^(?:show|status|log|blame|ls-files|cat-file)$/u.test(inspection[1] || '')
            || inspection[1] === 'diff' && !inspectionOptions.some(option => ['--check', '--exit-code', '--quiet'].includes(option)))) {
        return 'only inspect or print source instead of execute a focused validation';
    }
    const mavenCommand = parseMavenFocusedCommand(tokens);
    if (mavenCommand && !literalOptionsBound) return mavenCommand.unsafeReason;
    const options = parseFocusedCommandOptions(tokens);
    const loaderOperands = getFocusedNodeLoaderOperands(tokens);
    const loaderReason = getUnsafeNodeLoaderReason(tokens, loaderOperands);
    if (loaderReason) return loaderReason;
    const valueIndexes = new Set([...options.consumedIndexes].filter((index) => !options.optionIndexes.has(index)));
    const optionTokens = tokens.filter((_, index) => !valueIndexes.has(index));
    // Quoted fragments can conceal path prefixes until their tokens are reconstructed.
    if (tokens.some((token, index) => !options.literalSelectorValueIndexes.has(index)
        && /^(?:\/|[a-z]:)|(?:^|\/)\.\.(?:\/|$)/iu.test(normalizeFocusedTargetPath(token)))) {
        return 'escape authenticated repository scope with absolute or traversal paths';
    }
    const firstToken = tokens[0] || '';
    const optionNames = optionTokens.filter((token) => token.startsWith('-')).map(normalizeFocusedOptionName);
    if (REVIEWER_PACKAGE_EXEC_WRAPPER_PATTERN.test(firstToken)) {
        return 'use package-execution wrappers that may fetch dependencies implicitly';
    }
    if (
        REVIEWER_PACKAGE_MANAGER_PATTERN.test(firstToken)
        // `bundle exec` only runs gems already resolved by Gemfile.lock.
        && !/^bundle$/iu.test(firstToken)
        && tokens.slice(1).some((token) => /^(?:exec|dlx|x)$/iu.test(token))
    ) {
        return 'use package-execution wrappers that may fetch dependencies implicitly';
    }
    if (hasReviewerInlineInterpreterOption(firstToken, optionTokens)) {
        return REVIEWER_INLINE_INTERPRETER_REASON;
    }
    if (optionNames.some((option) => REVIEWER_MUTATING_FOCUSED_OPTION_NAMES.has(option))) {
        return 'use validation-runner flags that may mutate source files or snapshots';
    }
    if (optionNames.some((option) => REVIEWER_OUTPUT_FOCUSED_OPTION_NAMES.has(option)
        && !(mavenCommand && option === '-o'))) {
        return 'use validation-runner flags that may write output artifacts';
    }
    if (optionNames.some((option) => REVIEWER_INTERACTIVE_FOCUSED_OPTION_NAMES.has(option))) {
        return 'use interactive, watching, serving, or debugger validation-runner flags';
    }
    if (/^tsc$/iu.test(firstToken) && !optionNames.includes('--noemit')) {
        return 'run TypeScript compilation without --noEmit, which may write output artifacts';
    }
    const programIndex = options.programIndex;
    if (!literalOptionsBound && tokens.some((token, index) => token.startsWith('-')
        && !valueIndexes.has(index)
        && !loaderOperands.some((operand) => operand.optionIndex === index)
        && !REVIEWER_SAFE_FOCUSED_OPTION_NAMES.has(normalizeFocusedOptionName(token))
        && !isSafeNodeSyntaxCheckToken(tokens, index, options, programIndex))) {
        return 'use unrecognized validation-runner options whose side effects are not authenticated';
    }
    return null;
}

export function authenticatedFocusedCommandViolation(command: string, tokens: string[]): string | null {
    const effectTokens = focusedSideEffectTokens(tokens);
    const executable = effectTokens[0];
    const normalized = command.replace(/^\s*(?:"(?:\\[\s\S]|[^"\\])*"|'[^']*'|\S+)/u, executable);
    const sideEffectInvocation = effectTokens
        .map(token => /^[\p{L}\p{N}_.:/\\-]+$/u.test(token) ? token : JSON.stringify(token)).join(' ');
    const loaders = getFocusedNodeLoaderOperands([executable, ...tokens.slice(1)]);
    return getUnsafeFocusedCommandShellReason(command, new Set(loaders.map(({ value }) => value)))
        || getUnsafeFocusedCommandReason(normalized, true)
        || getUnsafeFocusedCommandReason(sideEffectInvocation, true);
}
