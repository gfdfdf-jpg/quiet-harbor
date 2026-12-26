import * as fs from 'node:fs';
import { splitCommandLine } from '../../../../core/command-line';
import { resolveNextStep, type NextStepStatus } from '../../../../gates/next-step/next-step';
import { isOpenNextStepStatus } from '../../../../gates/next-step/next-step-progress-invariant';
import { resolvePathInsideRepo } from '../../../../gates/shared/helpers';

/**
 * Out-of-order guard for gates an agent may run instead of the one next-step named. Next-step inspection is
 * side-effect free, so asking it changes nothing. A gate is refused only when the navigator positively routes an
 * intact cycle elsewhere; a navigator that cannot route (it throws, or needs effects executed first) never blocks
 * the gate, so recovery paths stay available.
 */
export interface NavigatorRoute {
    readonly failedReviewType?: string | null;
    readonly nextGate: string | null;
    readonly status: NextStepStatus;
    /** --review-type of the named command, when it has one. */
    readonly lane: string;
    readonly navigatorCommand: string;
    readonly commands: readonly string[];
}

/** Steps of one lane's reviewer launch after its context exists. */
export const REVIEW_LAUNCH_GATES: readonly string[] = Object.freeze([
    'record-review-routing',
    'prepare-reviewer-launch',
    'record-reviewer-delegation-started',
    'complete-reviewer-launch',
    'record-review-result'
]);

/** Gates after every required review is recorded. */
export const POST_REVIEW_GATES: readonly string[] = Object.freeze([
    'required-reviews-check',
    'doc-impact-gate',
    'project-memory-impact',
    'completion-gate'
]);

/** Gates of an intact cycle after its compile pass. */
export const POST_COMPILE_GATES: readonly string[] = Object.freeze([
    'full-suite-validation',
    'build-review-context',
    ...REVIEW_LAUNCH_GATES,
    ...POST_REVIEW_GATES
]);

/** Gates of an intact cycle moving forward through implementation, validation, review and closeout. */
export const INTACT_CYCLE_FORWARD_GATES: readonly string[] = Object.freeze([
    'implementation',
    'compile-gate',
    ...POST_COMPILE_GATES
]);

/** The task a gate command means when it names only its preflight; empty when that file cannot tell. */
export function readPreflightTaskId(repoRoot: string, preflightPath: unknown): string {
    try {
        const resolved = resolvePathInsideRepo(String(preflightPath || ''), repoRoot, { allowMissing: true });
        const preflight = resolved && fs.existsSync(resolved)
            ? JSON.parse(fs.readFileSync(resolved, 'utf8')) as { task_id?: unknown } : null;
        return String(preflight?.task_id || '').trim();
    } catch {
        return '';
    }
}

export function readNavigatorRoute(repoRoot: string, taskId: string): NavigatorRoute | null {
    let result: ReturnType<typeof resolveNextStep>;
    try {
        result = resolveNextStep({ repoRoot, taskId });
    } catch {
        return null;
    }
    const commands = result.commands.map((entry) => entry.command);
    let lane = '';
    if (commands[0]) {
        try {
            const argv = splitCommandLine(commands[0]);
            const index = argv.indexOf('--review-type');
            lane = index >= 0 ? String(argv[index + 1] || '') : '';
        } catch {
            lane = '';
        }
    }
    return {
        failedReviewType: result.review.failed_review_type,
        nextGate: result.next_gate,
        status: result.status,
        lane,
        navigatorCommand: result.navigator_command || '',
        commands
    };
}

export function routeNamesGate(route: NavigatorRoute, gate: string): boolean {
    // Only the command's own verb counts: a quoted value, such as the task intent, may contain the same words.
    return route.nextGate === gate || route.commands.some((command) => {
        let argv: string[];
        try {
            argv = splitCommandLine(command);
        } catch {
            return true; // An unreadable command never blocks the gate.
        }
        const verb = argv.indexOf('gate');
        return verb >= 0 && argv[verb + 1] === gate;
    });
}

/** The navigator routes an intact cycle to one of `gates`, and does not name `gate` itself. */
export function routesIntactCycleElsewhere(route: NavigatorRoute | null, gate: string, gates: readonly string[]): route is NavigatorRoute {
    return !!route && isOpenNextStepStatus(route.status)
        && gates.includes(String(route.nextGate)) && !routeNamesGate(route, gate);
}

export function formatOutOfOrderRefusal(gate: string, taskId: string, route: NavigatorRoute, consequence: string): string {
    return `${gate} is out of order for task '${taskId}': next-step routes the current cycle to `
        + `'${route.nextGate}${route.lane ? ` (${route.lane})` : ''}'. ${consequence} Nothing was changed. `
        + 'Run next-step and follow the gate it names'
        + (route.navigatorCommand ? `: ${route.navigatorCommand}` : '.');
}

/** next-step reaches these gates only when the current cycle's task test result already counts. */
const GATES_AFTER_TASK_TESTS: readonly string[] = Object.freeze(['project-memory-impact', 'doc-impact-gate', 'completion-gate']);

/**
 * A repeated task test command while next-step routes elsewhere. `stillValidAnswer` replaces the refusal when the caller has
 * read a result that counts for the requested preflight; next-step's route alone does not prove one.
 */
export function readOutOfOrderTaskTestRefusal(
    repoRoot: string, taskId: string, gate: 'task-test-validation' | 'task-test-selection'
): { refusal: string; stillValidAnswer: string | null } | null {
    const route = readNavigatorRoute(repoRoot, taskId);
    const routedGate = gate === 'task-test-validation' ? 'full-suite-validation' : gate;
    if (!routesIntactCycleElsewhere(route, routedGate, [...REVIEW_LAUNCH_GATES, ...POST_REVIEW_GATES])) return null;
    const namesRequestedAction = gate === 'task-test-validation' ? routeNamesGate(route, gate)
        : route.commands.some(command => /\bworkflow\s+set\s+.*--task-test-command(?:\s|=)/u.test(command));
    if (namesRequestedAction) return null;
    return {
        refusal: formatOutOfOrderRefusal(gate, taskId, route, 'The current test evidence is still bound to the review cycle.'),
        stillValidAnswer: gate === 'task-test-validation' && GATES_AFTER_TASK_TESTS.includes(String(route.nextGate))
            ? `The task test result of task '${taskId}' is still valid. The tests were not run again and nothing was changed. `
                + `Next step: '${route.nextGate}'${route.navigatorCommand ? `. Run ${route.navigatorCommand}` : ''}`
            : null
    };
}

/**
 * required-reviews-check while a review still has to be launched or recorded can only fail. The recorded failure would
 * start the test evidence of the cycle over, so the check is refused before it records anything.
 */
export function readOutOfOrderReviewsCheckRefusal(
    repoRoot: string, options: { taskId?: unknown; preflightPath?: unknown }
): { taskId: string; refusal: string } | null {
    const taskId = String(options.taskId || '').trim() || readPreflightTaskId(repoRoot, options.preflightPath);
    if (!taskId) return null;
    const route = readNavigatorRoute(repoRoot, taskId);
    return routesIntactCycleElsewhere(route, 'required-reviews-check', [
        'compile-gate', 'full-suite-validation', 'build-review-context', ...REVIEW_LAUNCH_GATES
    ])
        ? { taskId, refusal: formatOutOfOrderRefusal('required-reviews-check', taskId, route,
            route.nextGate === 'compile-gate' || route.nextGate === 'full-suite-validation'
                ? `Run required-reviews-check only after '${route.nextGate}'.`
                : 'A required review is not recorded yet, so the check could only fail.') }
        : null;
}
