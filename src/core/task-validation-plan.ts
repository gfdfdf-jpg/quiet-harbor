import type { EffectiveReviewSnapshot } from '../policy/effective-review-snapshot';
import { isDeepStrictEqual } from 'node:util';
import { inspectValidationCommand, literalValidationValues, type ValidationCommandDescriptor, type ValidationCommandPurpose } from './validation-command-contract';
import { isIntermediateSelection, intermediateSourcePathKey } from './intermediate-selected-cases';
import { validationRelativePath } from './validation-relative-path';
import { validationDigest } from './project-validation-identity';
import { isPlainRecord } from './records';
import { quoteCommandValue } from './command-quoting';
import { matchAnyRegex } from '../gate-runtime/text-utils';
import { indexTaskTestSelectors } from './task-test-selectors';
export { literalValidationValues } from './validation-command-contract';

/** Task-local declarations. A relation proves identity, never assertion semantics. */
export interface TaskValidationTarget {
    path: string;
    sha256: string;
    invocation: number;
    association: 'literal' | 'symbolic';
    selector: string;
    reason?: string;
}
export interface TaskValidationSupport {
    path: string;
    sha256: string;
    role: 'helper' | 'fixture' | 'runner' | 'config';
    targets: string[];
}
export interface TaskValidationPlan {
    schema_version: 1;
    descriptor: ValidationCommandDescriptor;
    targets: TaskValidationTarget[];
    support: TaskValidationSupport[];
    inputs: Array<{ path: string; sha256: string }>;
    requires_semantic_review: boolean;
    binding?: { task_id: string; workspace_root: string; task_mode_entry_sha256: string;
        preflight_sha256: string; scope_sha256: string; scope_content_sha256: string; selected_at: string };
}
export interface TaskValidationDeclaration {
    targets?: Array<{ path: string; invocation?: number; selector?: string; entrypoint?: string; reason?: string }>;
    support?: Array<{ path: string; role: TaskValidationSupport['role']; targets: string[] }>;
}
export interface TaskValidationProcess {
    execution_id: string;
    invocation: number;
    executable: string;
    argv: string[];
    cwd: string;
    started_at: string;
    completed_at: string;
    exit_code: number;
    timed_out: boolean;
    cancelled: boolean;
    output_sha256: string;
    scope_before: string;
    scope_after: string;
}
export interface TaskValidationProcessEvidence {
    schema_version: 1;
    selection_sha256: string;
    invocations: TaskValidationProcess[];
}

/** Built-in free trusts the executor's explicit mapping after normal plan validation. */
function trustsTestMapping(snapshot: unknown): boolean {
    const source = isPlainRecord(snapshot) ? snapshot.source : null;
    return isPlainRecord(source) && source.effective_profile_source === 'built_in' && source.effective_profile === 'free';
}

/** Unverified associations and changed test-like support need an independent test review. */
export function taskValidationRequiresSemanticReview(plan: TaskValidationPlan | undefined,
    changedFiles: readonly string[], testRegexes: readonly string[], snapshot?: unknown): boolean {
    if (!plan) return false;
    if (plan.requires_semantic_review && !trustsTestMapping(snapshot)) return true;
    const key = (file: string) => process.platform === 'win32' ? file.replace(/\\/gu, '/').toLowerCase() : file.replace(/\\/gu, '/');
    const changed = new Set(changedFiles.map(key));
    return plan.support.some(item => changed.has(key(item.path)) && matchAnyRegex(item.path, [...testRegexes], {
        skipInvalidRegex: true, caseInsensitive: true
    }));
}

/** Both review admission and completion enforce the same mandatory lane. */
export function taskValidationSemanticReviewViolations(plan: TaskValidationPlan | undefined,
    changedFiles: readonly string[], testRegexes: readonly string[], requiredReviews: Record<string, unknown>, snapshot?: unknown): string[] {
    return taskValidationRequiresSemanticReview(plan, changedFiles, testRegexes, snapshot)
        && requiredReviews.test !== true
        ? ['Task validation semantic mapping requires mandatory test review. Run garda gate restart-coherent-cycle, then complete the test review lane.'] : [];
}

const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim()
    && value.length <= 4096 && !/[\0\r\n]/u.test(value);
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);

export function parseTaskValidationDeclaration(value: unknown): TaskValidationDeclaration {
    if (!isPlainRecord(value) || Object.keys(value).some(key => !['targets', 'support'].includes(key))
        || value.targets !== undefined && !Array.isArray(value.targets)
        || value.support !== undefined && !Array.isArray(value.support)) throw new Error('Invalid task test plan declaration.');
    for (const claim of value.targets ?? []) {
        if (!isPlainRecord(claim) || !text(claim.path)
            || Object.keys(claim).some(key => !['path', 'invocation', 'selector', 'entrypoint', 'reason'].includes(key))
            || claim.invocation !== undefined && (!Number.isSafeInteger(claim.invocation) || Number(claim.invocation) < 0)
            || claim.selector !== undefined && !text(claim.selector)
            || claim.entrypoint !== undefined && !text(claim.entrypoint)
            || claim.reason !== undefined && !text(claim.reason)
            || claim.entrypoint !== undefined && claim.selector !== undefined)
            throw new Error('Invalid task test target mapping.');
    }
    for (const claim of value.support ?? []) {
        if (!isPlainRecord(claim) || !text(claim.path) || !['helper', 'fixture', 'runner', 'config'].includes(String(claim.role))
            || Object.keys(claim).some(key => !['path', 'role', 'targets'].includes(key))
            || !Array.isArray(claim.targets) || !claim.targets.length || !claim.targets.every(text))
            throw new Error('Invalid task test support mapping.');
    }
    return value as TaskValidationDeclaration;
}

export function taskValidationLiteralAssociation(tokens: readonly string[], target: string): string | null {
    return indexTaskTestSelectors(tokens, false).match(target);
}

/** An unexecuted literal declaration proves target identity only, never process success. */
export function declaredValidationCommandTargets(command: string, candidates: readonly string[]): string[] {
    const descriptor = inspectValidationCommand(command, 'validation').descriptor;
    if (!descriptor) return [];
    const [run] = descriptor.invocations;
    if (!run) return [];
    const selectors = indexTaskTestSelectors([run.executable, ...run.argv]);
    return candidates.filter(target => selectors.match(target) !== null);
}

/** Claim A from captured intermediate inputs. Process authenticity is checked by its caller. */
export function genericBoundCommandTargets(command: string, binding: unknown, candidates: readonly string[]): string[] {
    if (!isPlainRecord(binding) || !isIntermediateSelection(binding.before) || !Array.isArray(binding.after)) return [];
    const selection = binding.before;
    if (binding.after.length !== selection.sources.length || selection.sources.some((source, index) =>
        validationDigest(source) !== validationDigest((binding.after as unknown[])[index]))) return [];
    const descriptor = inspectValidationCommand(command, 'validation', { allowConjunction: true }).descriptor;
    if (!descriptor) return [];
    const tokens = descriptor.invocations.flatMap(invocation => [invocation.executable, ...invocation.argv]);
    const literals = new Set(literalValidationValues(tokens));
    const selectors = descriptor.invocations.map(run => indexTaskTestSelectors([run.executable, ...run.argv]));
    const candidateKeys = new Set(candidates.map(intermediateSourcePathKey));
    const sources = new Set(selection.sources.map(source => intermediateSourcePathKey(source.path)));
    const targets = selection.cases.length ? selection.cases.map(claim => claim.source)
        : selection.sources.filter(source => candidateKeys.has(intermediateSourcePathKey(source.path))).map(source => source.path);
    if (selection.cases.some(claim => !literals.has(claim.selector))) return [];
    for (const target of targets) {
        try { if (validationRelativePath(target) !== target) return []; } catch { return []; }
        if (!sources.has(intermediateSourcePathKey(target))) return [];
        if (!selection.cases.length && !selectors.some(index => index.match(target))) return [];
    }
    return [...new Set(targets)];
}

interface UnboundTarget {
    path: string;
    claim: NonNullable<TaskValidationDeclaration['targets']>[number] | undefined;
    commands: ReadonlyArray<{ index: number; tokens: readonly string[] }>;
}

type TargetMapping = NonNullable<TaskValidationDeclaration['targets']>[number];

/** The argument that names this file or selects the module of this test, otherwise the started script; null when several commands could run it. */
export function suggestTaskTestMapping({ path: target, commands }: Pick<UnboundTarget, 'path' | 'commands'>, multipleCommands: boolean): TargetMapping | null {
    const naming = commands.flatMap(({ index, tokens }) => {
        const entrypoint = tokens.find(token => token.replace(/\\/gu, '/').replace(/^\.\//u, '') === target);
        return entrypoint ? [{ index, entrypoint }] : [];
    });
    if (naming.length === 1) return { path: target, ...(multipleCommands ? { invocation: naming[0].index } : {}),
        entrypoint: naming[0].entrypoint, reason: `This command runs ${target}.` };
    const folders = target.split('/').slice(0, -1);
    // `test` or `src` as an argument is a runner verb or a source root, not a module.
    const modules = new Set(folders.map((_, index) => folders.slice(0, index + 1).join('/')).filter(folder => !/^(?:tests?|src|spec)$/u.test(folder)));
    const selecting = commands.flatMap(({ index, tokens }) => {
        const entrypoint = tokens.slice(1).find(token => token.split(',').some(item => modules.has(item)));
        return entrypoint ? [{ index, entrypoint }] : [];
    });
    if (selecting.length > 1 || (!selecting.length && commands.length > 1)) return null;
    const { index, tokens } = commands[0];
    const started = tokens.find(token => /^[^-].*\.\w+$/u.test(token)) ?? tokens[0];
    const [selected = { index, entrypoint: started }] = selecting;
    return { path: target, ...(multipleCommands ? { invocation: selected.index } : {}), entrypoint: selected.entrypoint,
        reason: selecting.length ? `The argument ${selected.entrypoint} selects the module that runs this test.` : `${started} runs this test.` };
}

const describeCommands = (commands: UnboundTarget['commands']): string =>
    commands.map(({ index, tokens }) => `${index} (${tokens.join(' ')})`).join(', ');

/** Without a complete, accepted mapping the message says what is open instead of printing a guess. */
function describeUnboundTargets(unbound: readonly UnboundTarget[], commandCount: number, unmapped: UnboundTarget['commands'],
    acceptedMapping: (suggested: TargetMapping[]) => TaskValidationDeclaration | null): string {
    const named = [...new Set(unbound.map(({ path: target, claim }) => `'${target}'`
        + (claim?.selector ? ` (selector '${claim.selector}' does not name this test)`
            : claim?.entrypoint ? ` (entrypoint '${claim.entrypoint}' needs a reason and must be a whole argument of its command)` : '')))];
    const suggested = unbound.flatMap(item => suggestTaskTestMapping(item, commandCount > 1) ?? []);
    const mapping = suggested.length === unbound.length ? acceptedMapping(suggested) : null;
    return `Target${named.length > 1 ? 's' : ''} ${named.join(', ')} ${named.length > 1 ? 'have' : 'has'} no exact argv association. `
        + 'Name the test itself in the command: its path, file name, stem or class as a whole argument or list item. '
        + (mapping ? 'If the command only selects its module or runs a script, map it to that argument and correct the reason to what really happens: '
            + `--task-test-plan ${quoteCommandValue(JSON.stringify(mapping))}`
            : 'Otherwise map each of them in --task-test-plan to the command that runs it: invocation is the command number, entrypoint a whole argument '
            + `of that command, reason what it runs. Every command needs a target; invocation without one: ${describeCommands(unmapped) || 'none'}.`);
}

/** All inputs have been captured through the caller's contained-file reader at admission. */
export function buildTaskValidationPlan(command: string, sources: readonly { path: string; sha256: string }[],
    declaration: TaskValidationDeclaration = {}, inputs: readonly { path: string; sha256: string }[] = [],
    purpose: ValidationCommandPurpose = 'test'): TaskValidationPlan {
    const admission = inspectValidationCommand(command, purpose, { allowConjunction: true });
    if (!admission.supported || !admission.descriptor?.invocations.length)
        throw new Error(admission.violation ?? 'Declare at least one literal task test command.');
    const descriptor = admission.descriptor;
    declaration = parseTaskValidationDeclaration(declaration);
    const claims = declaration.targets ?? [], supportClaims = declaration.support ?? [];
    if (claims.some(claim => !isPlainRecord(claim) || !text(claim.path)
        || Object.keys(claim).some(key => !['path', 'invocation', 'selector', 'entrypoint', 'reason'].includes(key)))
        || new Set(claims.map(claim => JSON.stringify([claim.path, claim.invocation]))).size !== claims.length)
        throw new Error('Task test target mappings must name distinct declared path/invocation pairs.');
    const supports = new Set(supportClaims.map(claim => claim.path));
    if (supports.size !== supportClaims.length) throw new Error('Duplicate task support paths.');
    const sourceMap = new Map<string, { path: string; sha256: string }>();
    for (const source of sources) {
        if (sourceMap.has(source.path) && sourceMap.get(source.path)!.sha256 !== source.sha256)
            throw new Error(`Conflicting source hashes for ${source.path}.`);
        sourceMap.set(source.path, source);
    }
    const runnable = [...sourceMap.values()].filter(source => !supports.has(source.path));
    if (!runnable.length) throw new Error('Declare at least one runnable task test target.');
    const runnablePaths = new Set(runnable.map(source => source.path)), claimsByPath = new Map<string, typeof claims>();
    for (const claim of claims) {
        if (!runnablePaths.has(claim.path)) throw new Error('Mapping names an undeclared task test target.');
        const prior = claimsByPath.get(claim.path);
        if (prior) prior.push(claim); else claimsByPath.set(claim.path, [claim]);
    }
    const invocations = descriptor.invocations.map((invocation, index) => {
        const tokens = [invocation.executable, ...invocation.argv];
        return { index, tokens, selectors: indexTaskTestSelectors(tokens) };
    });
    const unbound: UnboundTarget[] = [];
    const targets = runnable.flatMap(source => {
        const declared = claimsByPath.get(source.path) ?? [];
        return (declared.length ? declared : [undefined]).flatMap(claim => {
            const candidates = invocations.filter(item => claim?.invocation === undefined || item.index === claim.invocation);
            const matches = candidates.flatMap<TaskValidationTarget>(({ index, tokens, selectors }) => {
                const selector = selectors.match(source.path, claim?.selector);
                if (selector && !claim?.entrypoint) return [{ ...source, invocation: index, association: 'literal' as const, selector,
                    ...(claim?.reason ? { reason: claim.reason } : {}) }];
                if (claim?.entrypoint && tokens.includes(claim.entrypoint) && text(claim.reason))
                    return [{ ...source, invocation: index, association: 'symbolic' as const, selector: claim.entrypoint, reason: claim.reason }];
                return [];
            });
            if (!matches.length) unbound.push({ path: source.path, claim, commands: candidates.length ? candidates : invocations });
            return matches;
        });
    });
    const boundInvocations = new Set(targets.map(target => target.invocation));
    const unmapped = invocations.filter(({ index }) => !boundInvocations.has(index));
    if (unbound.length) {
        const refusedClaims = new Set(unbound.map(({ claim }) => claim));
        throw new Error(describeUnboundTargets(unbound, invocations.length, unmapped, suggested => {
            const completed = { ...declaration, targets: [...claims.filter(claim => !refusedClaims.has(claim)), ...suggested] };
            try { buildTaskValidationPlan(command, sources, completed, inputs, purpose); } catch { return null; }
            return completed;
        }));
    }
    if (unmapped.length)
        throw new Error(`Every declared command needs its own task test targets. Invocation without one: ${describeCommands(unmapped)}. `
            + 'Remove that command, or map the test it runs in --task-test-plan with its invocation number, an entrypoint (a whole argument of that command) '
            + 'and a reason. A test that several commands run needs one mapping for each of them.');
    const support = supportClaims.map(claim => {
        const source = sourceMap.get(claim.path);
        if (!source || !['helper', 'fixture', 'runner', 'config'].includes(claim.role)
            || !Array.isArray(claim.targets) || !claim.targets.length
            || claim.targets.some((target: unknown) => typeof target !== 'string' || !runnablePaths.has(target)))
            throw new Error(`Support '${claim.path}' needs a role and a mapping to declared runnable targets.`);
        return { ...source, role: claim.role, targets: [...claim.targets] };
    });
    return { schema_version: 1, descriptor, targets, support, inputs: inputs.map(input => ({ ...input })),
        requires_semantic_review: targets.some(target => target.association === 'symbolic') };
}

/** Pure projection of authenticated retained facts; consumers never rediscover the stack. */
export function taskValidationProcessViolations(plan: TaskValidationPlan, value: unknown, expected: 'pass' | 'failure' = 'pass'): string[] {
    const refuse = (reason: string) => [`Task test process integrity: ${reason} Select current own tests and rerun task-test-validation.`];
    if (plan.binding && (!text(plan.binding.workspace_root) || !Number.isFinite(Date.parse(plan.binding.selected_at))))
        return refuse('invalid selected worktree or selection chronology.');
    if (!isPlainRecord(value) || value.schema_version !== 1 || value.selection_sha256 !== validationDigest(plan)
        || !Array.isArray(value.invocations) || value.invocations.length !== plan.descriptor.invocations.length)
        return refuse('missing or mismatched selection/execution binding.');
    const ids = new Set<string>();
    let previousEnd = -Infinity;
    let failed = false;
    for (const [index, raw] of value.invocations.entries()) {
        const invocation = plan.descriptor.invocations[index];
        if (!isPlainRecord(raw) || raw.invocation !== index || !text(raw.execution_id) || ids.has(raw.execution_id)
            || raw.executable !== invocation.executable || !Array.isArray(raw.argv) || !raw.argv.every(item => typeof item === 'string')
            || validationDigest(raw.argv) !== validationDigest(invocation.argv)
            || !text(raw.cwd) || plan.binding && raw.cwd !== plan.binding.workspace_root
            || !hash(raw.output_sha256) || !hash(raw.scope_before) || raw.scope_before !== raw.scope_after)
            return refuse('damaged invocation, output or source scope binding.');
        const start = typeof raw.started_at === 'string' ? Date.parse(raw.started_at) : NaN;
        const end = typeof raw.completed_at === 'string' ? Date.parse(raw.completed_at) : NaN;
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < previousEnd || end < start
            || plan.binding && start < Date.parse(plan.binding.selected_at))
            return refuse('invalid execution chronology.');
        if (!Number.isInteger(raw.exit_code) || raw.timed_out !== false || raw.cancelled !== false)
            return refuse('a declared task command did not complete.');
        failed ||= raw.exit_code !== 0;
        if (expected === 'pass' && raw.exit_code !== 0) return refuse('a declared task command did not pass.');
        previousEnd = end; ids.add(raw.execution_id);
    }
    if (expected === 'failure' && !failed) return refuse('expected RED requires a genuine nonzero selected process exit.');
    return [];
}

/** A new selection may reuse an authenticated execution only while every input and task scope is identical. */
export function reusableTaskValidationPlan(current: TaskValidationPlan, retained: unknown): TaskValidationPlan | undefined {
    if (!current.binding || !isPlainRecord(retained) || !isPlainRecord(retained.binding)
        || !hash(retained.binding.preflight_sha256)) return undefined;
    const identity = (plan: Record<string, unknown>, binding: Record<string, unknown>) => ({
        ...plan, binding: { ...binding, selected_at: undefined, preflight_sha256: undefined }
    });
    return isDeepStrictEqual(identity(current as unknown as Record<string, unknown>, current.binding),
        identity(retained, retained.binding)) ? retained as unknown as TaskValidationPlan : undefined;
}

/** Shared ownership of case meaning: mandatory test, otherwise capable code. */
export function taskValidationSemanticReviewLanes(snapshotLanes: EffectiveReviewSnapshot['lanes']): Array<'code' | 'test'> {
    const required = snapshotLanes.filter(lane => lane.definition.built_in
        && (lane.id === 'code' || lane.id === 'test') && lane.selection === 'required');
    // Case meaning belongs to test review. Code is the fallback for frozen policies
    // without mandatory test review; binding both repeats code after test-only validation.
    const testLane = required.find(lane => lane.id === 'test');
    const lanes = testLane ? [testLane] : required;
    const incapable = lanes.filter(lane => !lane.profile.capability_enabled).map(lane => lane.id);
    if (lanes.length === 0 || incapable.length > 0) {
        // Name the exact lanes and remedy; otherwise next-step can only repeat the failing command.
        throw new Error('Declared validation requires capable mandatory code or test review lanes'
            + (incapable.length > 0
                ? `; capability disabled: ${incapable.join(', ')}. Install a matching review skill `
                    + '(the baseline `test-review` skill covers test; `garda init` restores it if missing), then run '
                    + `\`garda review-capabilities enable ${incapable.join(' ')}\`; the task's frozen review policy only `
                    + 'includes the lane after task mode is entered again.'
                : '. Task/validation contract conflict: the frozen task policy selects no mandatory code/test lane '
                    + '(docs-only rules suppress both), but case-bearing validation requires independent semantic review. '
                    + 'Ask the operator to resolve the task scope or validation contract, then reset the task and enter it again. '
                    + 'Changing the profile alone cannot override docs-only scope rules.'));
    }
    return lanes.map(lane => lane.id as 'code' | 'test').sort();
}
