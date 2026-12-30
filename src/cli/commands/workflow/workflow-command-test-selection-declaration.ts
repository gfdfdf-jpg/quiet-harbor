import * as path from 'node:path';
import { normalizePath } from '../../../core/orchestrator-paths';
import { readValidationFile } from '../../../core/project-validation-identity';
import {
    buildTaskValidationPlan, parseTaskValidationDeclaration, suggestTaskTestMapping, taskValidationLiteralAssociation,
    type TaskValidationDeclaration, type TaskValidationPlan
} from '../../../core/task-validation-plan';
import { inspectValidationCommand } from '../../../core/validation-command-contract';
import type { getClassificationConfig } from '../../../gates/preflight/classify-change-config';
import { isClassifiedProductCodePath } from '../../../gates/preflight/classify-change-scope-category';
import { canonicalTarget, fail, readTarget } from './workflow-command-test-selection-targets';

/** The --task-test-plan declaration with canonical paths, and the repository file that supplied it. */
export function readTaskTestPlan(root: string, testPlan: unknown, bracketedTargets: Set<string>): {
    declaration: TaskValidationDeclaration; input?: { path: string; sha256: string };
} {
    let declaration: TaskValidationDeclaration = {};
    let input: { path: string; sha256: string } | undefined;
    if (testPlan !== undefined) {
        if (typeof testPlan !== 'string' || Buffer.byteLength(testPlan) > 1024 * 1024)
            fail('--task-test-plan requires a bounded JSON declaration.');
        try {
            let text = testPlan;
            if (text.startsWith('@')) {
                const absolute = path.resolve(root, text.slice(1));
                const relative = normalizePath(path.relative(root, absolute));
                const external = relative === '..' || relative.startsWith('../') || path.isAbsolute(relative);
                const file = external
                    ? readValidationFile(path.dirname(absolute), path.basename(absolute), 1024 * 1024)
                    : readValidationFile(root, canonicalTarget(relative), 1024 * 1024);
                // An external file supplies declaration text, like inline JSON. Its validated mappings
                // and the repository inputs they name are retained in the signed selection.
                if (!external) input = { path: relative, sha256: file.identity.sha256 };
                text = file.bytes.toString('utf8');
            }
            declaration = parseTaskValidationDeclaration(JSON.parse(text));
            const targetPath = (file: string) => canonicalTarget(file, bracketedTargets);
            declaration = { ...(declaration.targets ? { targets: declaration.targets.map(target => ({ ...target, path: targetPath(target.path) })) } : {}),
                ...(declaration.support ? { support: declaration.support.map(support => ({ ...support, path: canonicalTarget(support.path), targets: support.targets.map(targetPath) })) } : {}) };
        }
        catch (error) { fail(`--task-test-plan: ${error instanceof Error ? error.message : String(error)}`); }
    }
    return { declaration, input };
}

export interface UnmappedCheckFiles {
    message: string;
    /** What only the agent can fill in; null when the completed plan maps every file. */
    open: string | null;
    /** The declared plan with a mapping of each file to the command that runs it. */
    declaration: TaskValidationDeclaration;
}

/**
 * Task files that need a mapping before they count as tests: product code selected as a target, and a changed check
 * script whose command has no target yet. Product code keeps its source role. Only a symbolic binding makes
 * it a target, and the task profile determines whether that mapping needs independent review.
 */
export function describeUnmappedCheckFiles(command: string, targets: readonly string[], allTargets: readonly string[],
    declaration: TaskValidationDeclaration, taskFiles: ReadonlySet<string>,
    classification: ReturnType<typeof getClassificationConfig>): UnmappedCheckFiles | null {
    const claims = declaration.targets ?? [];
    const isProductCode = (file: string) => isClassifiedProductCodePath(file, classification);
    const productTargets = targets.filter(isProductCode);
    const foreign = productTargets.find(target => !taskFiles.has(target));
    if (foreign) fail(`product code '${foreign}' cannot be selected as a test target, because it is not a file of this task. `
        + 'If this is a related check script, add it to the task scope using --planned-changed-file on gate restart-coherent-cycle before mapping it. '
        + 'Otherwise remove it and any command that only runs it, and select a test with --focused-required-test-path <test-path>.');
    const selected = productTargets.filter(target => {
        const mappings = claims.filter(claim => claim.path === target);
        return !mappings.length || mappings.some(claim => !claim.entrypoint || !claim.reason?.trim());
    });
    // A refused command cannot be mapped; its own diagnostic follows.
    const invocations = inspectValidationCommand(command, 'test', { allowConjunction: true }).descriptor?.invocations ?? [];
    if (!invocations.length) return null;
    const commands = invocations.map(({ executable, argv }, index) => ({ index, tokens: [executable, ...argv] }));
    const idle = commands.filter(({ index, tokens }) => !allTargets.some(target => taskValidationLiteralAssociation(tokens, target))
        && !claims.some(claim => claim.invocation === index
            || claim.invocation === undefined && claim.entrypoint !== undefined && tokens.includes(claim.entrypoint)));
    const started = [...taskFiles].filter(file => !targets.includes(file) && isProductCode(file)
        && idle.some(({ tokens }) => tokens.some(token => normalizePath(token) === file)));
    const files = [...selected, ...started];
    if (!files.length) return null;
    const suggested = files.flatMap(file => suggestTaskTestMapping({ path: file, commands }, commands.length > 1) ?? []);
    const mapped = new Set(suggested.map(mapping => mapping.path));
    const unknown = files.filter(file => !mapped.has(file));
    const quoted = (paths: readonly string[]) => paths.map(file => `'${file}'`).join(', ');
    return {
        message: [
            ...(selected.length ? [`product code ${quoted(selected)} cannot be selected as a test target without an explicit in-scope inline test mapping.`] : []),
            ...(started.length ? [`The command that runs ${quoted(started)} has no test target of its own.`] : []),
            'If the file itself checks the task behavior, map it in --task-test-plan to the command that runs it and correct the reason to what really happens. '
                + 'Otherwise remove it and its command, and declare a separate regression test with --focused-required-test-path <test-path>.'
        ].join(' '),
        open: unknown.length ? `Name the command that runs ${quoted(unknown)}: invocation is the command number `
            + `(${commands.map(({ index, tokens }) => `${index}: ${tokens.join(' ')}`).join(', ')}), entrypoint a whole argument of that command.` : null,
        declaration: { ...declaration, targets: [...claims.filter(claim => !mapped.has(claim.path)), ...suggested] }
    };
}

export function validateTargets(command: string, targets: string[], root: string,
    declaration: TaskValidationDeclaration = {}): TaskValidationPlan {
    try { return buildTaskValidationPlan(command, targets.map(target => readTarget(root, target)), declaration); }
    catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
}

/** The violated plan rule of this command and these targets, without a refusal; null when the plan is complete. */
export function describePlanProblem(command: string, targets: readonly string[], root: string, declaration: TaskValidationDeclaration): string | null {
    try { buildTaskValidationPlan(command, targets.map(target => readTarget(root, target)), declaration); }
    catch (error) { return error instanceof Error ? error.message : String(error); }
    return null;
}

/** A shorter text cannot say what the selected tests cover. */
const MIN_REASON_LENGTH = 20;
const PLACEHOLDER = /<[^>]+>/u;

export interface SelectionReasonProblem {
    message: string;
    /** The reason with what is missing; a placeholder stays where only the agent knows the answer. */
    correctedReason: string;
}

/** `main.py` is not named by `tests/test_main.py`: only a whole repository-relative path counts. */
function removeWholePath(text: string, file: string): string {
    const literal = file.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    return text.replace(new RegExp(`(?<![\\p{L}\\p{N}_./@~+$-])(?:\\./)?${literal}(?![\\p{L}\\p{N}_/@~+$-]|\\.[\\p{L}\\p{N}_])`, 'gu'), ' ');
}

/**
 * What the reason still has to say: which behavior the tests cover and, for each unchanged regression test, which
 * changed file it covers. That file may also be named in the reason of the target's --task-test-plan mapping.
 * The wording is free; the independent test review judges the statement.
 */
export function describeReasonProblem(taskId: string, reason: string, targets: readonly string[], taskFiles: readonly string[],
    declaration: TaskValidationDeclaration = {}): SelectionReasonProblem | null {
    const slashed = (value: string) => value.replace(/\\/gu, '/');
    const namesPath = (value: string, file: string) => removeWholePath(value, file) !== value;
    // The target's own path is taken out first, so a part of it never counts as the changed file.
    const relates = (value: string, target: string) => taskFiles.some(file => namesPath(removeWholePath(value, target), file));
    const clauses = slashed(reason).split(/[;\n]/u);
    const unrelated = targets.filter(target => !taskFiles.includes(target)
        && !clauses.some(clause => namesPath(clause, target) && relates(clause, target))
        && !(declaration.targets ?? []).some(mapping => mapping.path === target && relates(slashed(mapping.reason ?? ''), target)));
    const unusable = reason.length < MIN_REASON_LENGTH || PLACEHOLDER.test(reason);
    if (!unusable && !unrelated.length) return null;
    const plural = unrelated.length > 1;
    const named = unrelated.map(target => `'${target}'`).join(', ');
    return {
        message: [
            ...(unusable ? [`--reason must say in at least ${MIN_REASON_LENGTH} characters and without <placeholders> `
                + 'which task behavior the selected tests cover.'] : []),
            ...(unrelated.length ? [`The unchanged regression target${plural ? 's' : ''} ${named} need${plural ? '' : 's'} an explicit relationship to a changed task file: `
                + `name ${plural ? 'each' : 'the'} target and the changed file it covers in one clause of --reason, clauses separated by semicolons. `
                + `Changed task files: ${taskFiles.join(', ') || 'none'}.`] : [])
        ].join(' '),
        correctedReason: [unusable ? `${taskId}: <task behavior the selected tests cover>` : reason,
            ...unrelated.map(target => `${target} covers <changed file path>`)].join('; ')
    };
}
