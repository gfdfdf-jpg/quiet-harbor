import { WHOLE_SCRIPT_SELECTOR_HINT } from '../../core/intermediate-selected-cases';
import { normalizePath } from '../shared/helpers';
import type {
    NextStepCommand,
    NextStepResult
} from './';
import { buildGatePathCommandParts, quoteCommandValue } from './next-step-command-parts';
import { isNextStepSafeExitCommand } from './next-step-progress-invariant';

/** No commands, or only the safe-exit preview the output builder appended. */
export function isOnlySafeExit(commands: readonly NextStepCommand[]): boolean {
    return commands.every(command => isNextStepSafeExitCommand(command));
}

/** The exact ` --selected-case <claim>` parts a route printed in its Reason, in order and without duplicates. */
function readBoundSelectedCaseParts(reason: string): string[] {
    const parts = [...reason.matchAll(/ --selected-case ('(?:[^']|''|'\\'')*'|"(?:[^"\\]|\\.)*")/gu)].map(match => ` --selected-case ${match[1]}`);
    return [...new Set(parts)];
}

/** The claim object of one printed ` --selected-case <quoted JSON>` part, or null when it cannot be read back. */
function parseSelectedCasePart(part: string): { source: string } & Record<string, unknown> | null {
    const quoted = part.replace(/^ --selected-case /u, '');
    try {
        const text = quoted.startsWith('\'')
            // The inverse of quoteCommandValue for this platform.
            ? quoted.slice(1, -1).replace(process.platform === 'win32' ? /''/gu : /'\\''/gu, '\'')
            : JSON.parse(quoted) as string;
        const claim = JSON.parse(text) as unknown;
        return claim && typeof claim === 'object' && typeof (claim as { source?: unknown }).source === 'string'
            ? claim as { source: string } & Record<string, unknown> : null;
    } catch {
        return null;
    }
}

/**
 * A ready grouped form for claims from more than one top-level directory (separate builds usually need separate
 * commands), built from the actual claims; null when they share one root or a claim cannot be read back.
 */
export function buildGroupedSelectedCaseExample(cliPrefix: string, taskId: string, preflightPath: string,
    claimParts: readonly string[]): string | null {
    const roots = new Map<string, Array<Record<string, unknown>>>();
    for (const part of claimParts) {
        const claim = parseSelectedCasePart(part);
        if (!claim) return null;
        const segments = normalizePath(claim.source).split('/');
        const root = segments.length > 1 ? segments[0] : '.';
        roots.set(root, [...(roots.get(root) ?? []), claim]);
    }
    if (roots.size < 2) return null;
    const groups = [...roots].map(([root, cases]) => ` --group ${quoteCommandValue(JSON.stringify({
        command: `<focused command for ${root}>`, selected_cases: cases }))}`);
    return `These cases come from ${[...roots.keys()].join(', ')}; when they need different commands, repeat --group with JSON `
        + '{"command":...,"selected_cases":[...]} instead of --command-source, --command and --selected-case, for example: '
        + `${cliPrefix} gate run-intermediate-command --task-id ${quoteCommandValue(taskId)} `
        + `${buildGatePathCommandParts({ preflight_path: preflightPath }).join(' ')}${groups.join('')} --repo-root "." `;
}

/**
 * Short instruction for a non-terminal result without an executable command, so the
 * navigator never leaves the agent at a dead end. Kept to one line to save tokens.
 */
export function buildNextStepInstruction(
    result: Pick<NextStepResult, 'status' | 'next_gate' | 'task_id' | 'navigator_command' | 'commands'>
        & Partial<Pick<NextStepResult, 'route_decision' | 'present_artifacts'>> & { reason?: string }
): string | null {
    // The reopen preview is the operator's read-only fallback, not the route's step: keep the route's own instruction.
    if (result.status === 'DONE' || !isOnlySafeExit(result.commands)) return null;
    const rerun = 'then rerun the Navigator.';
    const cliPrefix = result.navigator_command.split(' next-step ')[0] || 'garda';
    const preflightPath = result.present_artifacts?.find(artifact => artifact.key === 'preflight')?.path
        ?? `garda-agent-orchestrator/runtime/reviews/${result.task_id}-preflight.json`;
    const focusedCommand = `${cliPrefix} gate run-intermediate-command --task-id ${quoteCommandValue(result.task_id)} `
        + `--command-source targeted-test --command "<project focused test command>" `
        + `${buildGatePathCommandParts({ preflight_path: preflightPath }).join(' ')} --repo-root "."`;
    switch (result.next_gate) {
        case 'quality-checklist': {
            // Name the file here: a long Reason can push the path out of view.
            const answersPath = /answer in "?([^\s"]+\.json)"?/u.exec(result.reason || '')?.[1];
            return `fill "status" (PASS, WARN or ACTION_REQUIRED) and "answer" only for the entries that Reason asks for in `
                + `${answersPath ? answersPath : 'the answers file named in Reason'}, `
                + `cite trust-boundary negative-path evidence as "path#exact test name", ${rerun}`;
        }
        case 'run-intermediate-command': {
            // A route that already bound its cases names them in the full Reason; keep every exact claim here, since a
            // compact Reason may be cut before them. The generic claim is only for a route that named none.
            const claims = readBoundSelectedCaseParts(result.reason || '');
            const split = claims.length > 1
                ? buildGroupedSelectedCaseExample(cliPrefix, result.task_id, preflightPath, claims)
                    ?? 'For separate runners replace --command-source, --command and --selected-case with one '
                    + '--group \'{"command":"<focused command>","selected_cases":[<claims for this stack>]}\' per stack. '
                : '';
            return claims.length > 0
                ? `${focusedCommand.replace(/ --repo-root "\."$/u, '')}${claims.join('')} --repo-root "." `
                    + `Keep every --selected-case and match its selector to --command. ${WHOLE_SCRIPT_SELECTOR_HINT} ${split}${rerun}`
                : `${focusedCommand} `
                    + `(optional --selected-case '{"source":"<file>","case_id":"<id>","selector":"<arg>"}', bash t.sh uses t.sh per case), ${rerun}`;
        }
        case 'project-validation-evidence': {
            const reason = result.reason || '';
            // The producing route decided from typed facts and named the decision in Reason: never re-derive it from text.
            // Every producer of an approval or authority rejection is typed (declared validation, review recovery) and
            // marks that operator decision, so no text cue here can turn a user case id or path into one.
            if (result.route_decision === 'operator') {
                return `report the decision Reason names to the operator and wait; do not decide it yourself, ${rerun}`;
            }
            const rejectedRecipe = /\bRecipe (\S+) (?:retained\b|evidence rejected:)/iu.exec(reason);
            if (rejectedRecipe) {
                const recipeCommand = `${cliPrefix} gate run-intermediate-command --task-id ${quoteCommandValue(result.task_id)} `
                    + `--recipe-id ${quoteCommandValue(rejectedRecipe[1])} --repo-root "."`;
                return `fix the recipe failure named in Reason, then record a fresh current run: ${recipeCommand}, ${rerun}`;
            }
            // A selected case without a bound execution: rerun the focused check bound to that case.
            const unboundCase = /latest matching command for (\S+) \/ (\S+) is not an authenticated successful execution/u
                .exec(reason);
            if (unboundCase) {
                const selectedCase = JSON.stringify({ source: unboundCase[1], case_id: unboundCase[2], selector: '<selector>' });
                return `${focusedCommand} --selected-case '${selectedCase}', ${rerun}`;
            }
            if (/native case execution|focused intermediate evidence/iu.test(reason)) {
                return `fix what Reason names, then record a fresh current run: ${focusedCommand}, ${rerun}`;
            }
            // Untyped blocker (missing suite or recovery evidence, for example): a contract re-approval is offered only
            // by the typed operator decision above, never as a generic option here.
            return 'resolve the declared validation rejection in Reason; retry recipe evidence with its admitted --recipe-id, '
                + `or record the evidence Reason names, ${rerun}`;
        }
        case 'await-project-workspace':
        case 'await-split-workspace':
            return `leave the files and index of the other task untouched. Once those paths are clean, ${rerun}`;
        case 'await-project-validation':
            return `wait for the running project check to finish, ${rerun}`;
        case 'implementation':
        case 'test-first-expected-failure':
            return `make the code or test change described in Reason, ${rerun}`;
        case 'materialize-planned-scope':
            return `create or edit the planned files named in Reason, ${rerun}`;
        default:
            return result.status === 'WAITING_FOR_OPERATOR'
                ? `ask the operator the question in Reason, carry out the answer, ${rerun}` : `do what Reason says, ${rerun}`;
    }
}
