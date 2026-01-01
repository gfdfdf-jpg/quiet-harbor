import * as path from 'node:path';
import { invocationFileExists } from '../../core/invocation-file-observation';
import { readValidationFile } from '../../core/project-validation-identity';
import { isPlainRecord } from '../../core/records';
import type { TaskValidationDeclaration, TaskValidationPlan } from '../../core/task-validation-plan';
import { getChangedTestPaths } from '../full-suite/full-suite-test-selection';
import { loadFullSuiteValidationConfig } from '../full-suite/full-suite-validation';
import { readPreflightRecordedFailureRecheck } from '../full-suite/recorded-out-of-scope-follow-ups';
import { MISSING_TASK_TEST_SELECTION, STALE_TASK_TEST_SELECTION } from '../full-suite/task-full-suite-config';
import type { FullSuiteSettings } from './next-step-full-suite-readiness';
import {
    buildTaskTestSelectionCommand,
    buildTaskTestSelectionPrefill,
    type NextStepFullSuiteValidationRoutingOptions
} from './next-step-full-suite-routing';
import type { NextStepResolutionContext } from './next-step-resolution-context';

interface TaskTestSelectionCommand {
    command: string;
    declaration: TaskValidationDeclaration | undefined;
    mappingRequired: string[];
    planTargets: string[];
}

type TaskTestSelectionRouteOptions = Pick<NextStepFullSuiteValidationRoutingOptions,
    'testSelectionCommand' | 'testSelectionDeclaration' | 'testSelectionMappingRequired' | 'testSelectionPlanTargets'
    | 'testSelectionReconfirmsPrevious' | 'testSelectionTestFilesChanged'
    | 'testSelectionReferenceCommand' | 'testSelectionRequiresConfirmation'> & { testSelectionViolations: string[] };

/** The task test selection the navigator offers, prefilled from what this task changed, selected or recorded before. */
export interface TaskTestSelectionProposal {
    changedTests: readonly string[];
    requireConfirmation: boolean;
    /** The project-wide command of the workflow config; it can be another task's selection. */
    configuredCommand: string;
    /** The classified preflight rechecks an authenticated recorded failure with its original command. */
    rechecksRecordedFailure: boolean;
    routeOptions: TaskTestSelectionRouteOptions;
    /** The same proposal without reusing the command that failed. */
    narrowFrom: (failedCommand: string) => TaskTestSelectionCommand;
}

/** Whether a test file of an earlier selection is gone or has other bytes than when it was selected. */
function selectedTestFilesChanged(repoRoot: string, plan: TaskValidationPlan | undefined): boolean {
    return !plan || plan.targets.some(target => {
        try { return readValidationFile(repoRoot, target.path).identity.sha256 !== target.sha256; } catch { return true; }
    });
}

export function readTaskTestSelectionProposal(context: NextStepResolutionContext, options: {
    settings: FullSuiteSettings;
    /** Task test validation is enabled and this scope is not exempt from it. */
    selectionRequired: boolean;
    changedFiles: readonly string[];
    workflowConfig: Record<string, unknown> | null;
    /** The current preflight bytes are the ones its classification or compile recorded. */
    preflightAsClassified: boolean;
}): TaskTestSelectionProposal {
    const { repoRoot, taskId, cliPrefix, preflight } = context;
    const { selection, selectionCurrent } = options.settings;
    const carriedTargets = selection.status === 'stale'
        ? selection.targets.filter(file => invocationFileExists(path.resolve(repoRoot, file))) : selection.targets;
    const previousSelection = selection.status === 'stale' && selection.previousSelection ? { ...selection.previousSelection,
        testFilesChanged: selectedTestFilesChanged(repoRoot, selection.previousSelection.plan) } : undefined;
    const selectedPlan = selection.plan ?? previousSelection?.plan;
    const changedTests = options.selectionRequired ? getChangedTestPaths(repoRoot, options.changedFiles,
        selectedPlan?.targets.map(target => target.path), selectedPlan?.support.map(item => item.path)) : [];
    const selectionPolicy = isPlainRecord(options.workflowConfig?.task_test_selection)
        ? options.workflowConfig.task_test_selection : null;
    const requireConfirmation = selectionPolicy?.require_operator_confirmation === true;
    const recheck = preflight && options.preflightAsClassified
        && isPlainRecord(preflight.triggers) && preflight.triggers.recorded_failure_recheck === true
        ? readPreflightRecordedFailureRecheck(preflight) : null;
    const configuredCommand = loadFullSuiteValidationConfig(repoRoot).command;
    // The selection is bound to its preflight and target bytes, so a restart's refresh expires it. When this task's
    // earlier authenticated selection still covers every changed test, offer it for an explicit re-confirmation.
    const buildProposal = (narrowFrom?: string) => {
        const recordedCommand = narrowFrom ? undefined : recheck?.command;
        const proposal = buildTaskTestSelectionPrefill({ changedTests, carriedTargets,
            recordedTargets: recheck?.targets ?? [], selectedPlan, recordedCommand,
            previous: carriedTargets.length === selection.targets.length ? previousSelection : undefined,
            recordedDeclaration: narrowFrom ? undefined : recheck?.declaration, narrowFrom });
        const declaration = proposal.declaration ?? (proposal.mappingRequired.length ? { targets: [] } : undefined);
        return { ...proposal, declaration, command: buildTaskTestSelectionCommand(cliPrefix, taskId,
            proposal.focusedTargets, requireConfirmation, recordedCommand, proposal.previous, declaration) };
    };
    const prefill = buildProposal();
    return {
        changedTests,
        requireConfirmation,
        configuredCommand,
        rechecksRecordedFailure: recheck !== null,
        routeOptions: {
            testSelectionViolations: selection.status === 'stale'
                ? [selection.reason || STALE_TASK_TEST_SELECTION] : selection.status === 'missing'
                    ? [MISSING_TASK_TEST_SELECTION] : [],
            testSelectionCommand: prefill.command,
            testSelectionDeclaration: prefill.declaration,
            testSelectionMappingRequired: prefill.mappingRequired,
            testSelectionPlanTargets: prefill.planTargets,
            ...(prefill.previous ? { testSelectionReconfirmsPrevious: true,
                testSelectionTestFilesChanged: prefill.previous.testFilesChanged === true } : {}),
            // Printed as a reference only while this task's own selection is current; otherwise it may be another task's.
            ...(selectionCurrent ? { testSelectionReferenceCommand: configuredCommand } : {}),
            testSelectionRequiresConfirmation: requireConfirmation
        },
        narrowFrom: buildProposal
    };
}
