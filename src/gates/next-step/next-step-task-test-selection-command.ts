import { isDeepStrictEqual } from 'node:util';
import type { TaskValidationDeclaration, TaskValidationPlan } from '../../core/task-validation-plan';
import { inspectValidationCommand } from '../../core/validation-command-contract';
import { isTestFixtureCandidate } from '../review-remediation/review-remediation-scope-boundary';
import { quoteCommandValue } from './next-step-command-formatters';

const REGRESSION_TEST_PATH = '<path to an existing regression test>';
const TEST_PLAN_FILE = '@<path to task test plan JSON>';
/** The earlier reason can describe a test that no longer exists once a selected test file changed. */
const CHANGED_TESTS_REASON = '<new description of what the changed tests check, and their regression relationships>';

export function buildTaskTestSelectionCommand(
    cliPrefix: string, taskId: string, changedTests: readonly string[], requireConfirmation: boolean,
    recordedCommand?: string, previousSelection?: { command: string; reason: string; testFilesChanged?: boolean },
    declaration?: TaskValidationDeclaration, testPlan = TEST_PLAN_FILE
): string {
    const command = recordedCommand ?? previousSelection?.command;
    const parts = [`${cliPrefix} workflow set`,
        `--task-test-command ${quoteCommandValue(command ?? '<command that runs only this task\'s tests and required regressions>')}`,
        `--task-id ${quoteCommandValue(taskId)}`,
        `--reason ${quoteCommandValue(recordedCommand ? `${taskId} verifies the authenticated original failing test command.`
            : previousSelection?.testFilesChanged ? `${taskId} verifies ${CHANGED_TESTS_REASON}`
                : previousSelection?.reason ?? `${taskId} verifies <task behavior and regression relationships>`)}`,
        ...(changedTests.length || declaration?.targets?.length ? changedTests : [REGRESSION_TEST_PATH])
            .map(file => `--focused-required-test-path ${quoteCommandValue(file)}`)
    ];
    if (declaration) parts.push(`--task-test-plan ${quoteCommandValue(testPlan)}`);
    if (requireConfirmation) parts.push('--operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp of operator approval>"');
    parts.push('--target-root "."');
    return parts.join(' ');
}

export function buildTaskTestSelectionPrefill(input: {
    changedTests: readonly string[];
    carriedTargets: readonly string[];
    recordedTargets: readonly string[];
    selectedPlan?: TaskValidationPlan;
    previous?: { command: string; reason: string; targets: string[]; plan?: TaskValidationPlan; testFilesChanged?: boolean };
    recordedCommand?: string;
    recordedDeclaration?: TaskValidationDeclaration;
    narrowFrom?: string;
}) {
    // An e2e directory under scripts can contain harness code. Only a conventionally named
    // test or a target already declared by this task should be passed as a focused test here.
    const prior = input.previous;
    const plan = input.selectedPlan ?? prior?.plan;
    const carriedSupport = input.recordedDeclaration?.support ?? plan?.support;
    const knownSupport = new Set(carriedSupport?.map(item => item.path));
    const supportCandidates = input.changedTests.filter(file => !knownSupport.has(file)
        && !input.carriedTargets.includes(file) && !input.recordedTargets.includes(file)
        && (isTestFixtureCandidate(file) || (/(?:^|\/)scripts\//u.test(file)
            && !/\.(?:test|spec)\.[^./]+$|(?:^|\/)(?:(?:tests|__tests__)\/|test_[^/]+\.py$)/iu.test(file))));
    const targets = [...new Set([...input.changedTests.filter(file => !supportCandidates.includes(file) && !knownSupport.has(file)),
        ...input.carriedTargets, ...input.recordedTargets])];
    const previous = !input.recordedCommand && prior && prior.command !== input.narrowFrom
        && targets.every(file => prior.targets.includes(file)) ? prior : undefined;
    const command = input.recordedCommand ?? previous?.command;
    const descriptor = command ? inspectValidationCommand(command, 'test', { allowConjunction: true }).descriptor : null;
    const selectedTargets = plan?.targets.filter(target => targets.includes(target.path)) ?? [];
    const explicitlyMapped = new Set(selectedTargets.filter(target => target.association === 'symbolic' || target.reason)
        .map(target => target.path));
    const exactMappings = input.recordedDeclaration?.targets ?? (descriptor && isDeepStrictEqual(descriptor, plan?.descriptor)
        ? selectedTargets.filter(target => explicitlyMapped.has(target.path)).map(target => ({
            path: target.path, invocation: target.invocation, reason: target.reason,
            ...(target.association === 'symbolic' ? { entrypoint: target.selector } : { selector: target.selector })
        })) : []);
    const support: NonNullable<TaskValidationDeclaration['support']> = [
        ...(carriedSupport?.filter(item => !targets.includes(item.path) && item.targets.every(target => targets.includes(target)))
            .map(({ path, role, targets }) => ({ path, role, targets })) ?? []),
        ...supportCandidates.map(file => ({
            path: file, role: isTestFixtureCandidate(file) ? 'fixture' as const : 'helper' as const,
            targets: targets.length ? targets : [REGRESSION_TEST_PATH]
        }))
    ];
    const declaration: TaskValidationDeclaration | undefined = exactMappings.length || support.length
        ? { ...(exactMappings.length ? { targets: exactMappings } : {}), ...(support.length ? { support } : {}) } : undefined;
    const focusedTargets = targets.filter(file => !exactMappings.some(target => target.path === file));
    // A command taken over unchanged already runs with its own mapping.
    const planTargets = command ? [] : focusedTargets.length || exactMappings.length ? focusedTargets : [REGRESSION_TEST_PATH];
    const mappingRequired = [...new Set(selectedTargets.filter(target => target.association === 'symbolic'
        && focusedTargets.includes(target.path)).map(target => target.path))];
    return { targets, focusedTargets, previous, declaration, mappingRequired, planTargets };
}
