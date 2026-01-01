import type { TaskStubSignal } from '../../../../core/task-stub-signals';
import { emitMandatoryImplementationStartedEventAsync } from '../../../../gate-runtime/lifecycle-events';
import type { CompileGeneratedProtectedArtifactEvidence } from '../../../../gates/protected-control-plane/compile-generated-protected-artifacts';
import { assertSingleActiveImplementationOwner } from '../../../../gates/workspace/active-implementation-ownership';
import { normalizeOptionalPath } from '../../../gate-cli/gates-artifacts';
import type { CompileGateCommandOptions } from './compile-flow';
import { compileInputFingerprint, readCarriedCompilePass, type CarriedCompilePass } from './compile-flow-carried-pass';
import {
    selectCompileCommands,
    unresolvedCompileCommandSelection,
    type CompileCommandSelection,
    type FullTestCompileApproval
} from './compile-flow-command-selection';
import {
    executeCompileCommands,
    NO_COMPILE_EXECUTION,
    type CompileCommandExecutionSummary
} from './compile-flow-execution-retention';
import {
    admitCompileScope,
    checkCompileOutputScope,
    checkCompileReadiness,
    type CompileScopeAdmission,
    type CompileScopeFacts,
    type CompileScopeRequest
} from './compile-flow-scope-admission';
import { scanCompileStubSignals } from './compile-flow-stub-signals';

/** What this gate run did. It is filled in as the run proceeds, so a failure keeps all earlier facts. */
export interface CompileRun {
    selection: CompileCommandSelection;
    /** Sequence of the event that marks the compile start. */
    startTaskSequence: number | null;
    carried: CarriedCompilePass | null;
    inputFingerprint?: string;
    /** The commands were started, so the output log of an earlier run no longer holds. */
    commandsStarted: boolean;
    execution: Readonly<CompileCommandExecutionSummary>;
    generatedArtifacts: CompileGeneratedProtectedArtifactEvidence | null;
    stubSignals: TaskStubSignal[];
}

export function unstartedCompileRun(): CompileRun {
    return {
        selection: unresolvedCompileCommandSelection(), startTaskSequence: null, carried: null, commandsStarted: false,
        execution: NO_COMPILE_EXECUTION, generatedArtifacts: null, stubSignals: []
    };
}

/** Claims the implementation for this task and returns the sequence of the event that marks the compile start. */
async function recordCompileStart(
    { orchestratorRoot, repoRoot, taskId }: CompileScopeRequest,
    scope: Pick<CompileScopeFacts, 'preflightPath' | 'preflightHash'>,
    { preflight: { preflightContext }, workspaceSnapshot }: CompileScopeAdmission,
    compileCommands: string[]
): Promise<number | null> {
    assertSingleActiveImplementationOwner(repoRoot, taskId, 'compile gate');
    const launch = await emitMandatoryImplementationStartedEventAsync(orchestratorRoot, taskId, {
        preflight_path: normalizeOptionalPath(scope.preflightPath),
        preflight_hash_sha256: scope.preflightHash,
        scope_content_sha256: workspaceSnapshot.scope_content_sha256 ?? null,
        commands_path: null,
        compile_commands: compileCommands,
        changed_files_count: preflightContext.changed_files.length,
        changed_lines_total: preflightContext.changed_lines_total
    });
    return launch?.integrity?.task_sequence ?? null;
}

/**
 * Checks the scope, runs the compile commands or carries an earlier pass, and checks what the commands changed.
 * Returns the reason to fail the gate, or null; a check that cannot be made throws.
 */
export async function performCompile(run: CompileRun, scope: CompileScopeFacts, request: CompileScopeRequest,
    options: Pick<CompileGateCommandOptions,
        'preflightPath' | 'compileCommand' | 'compileNotApplicableReason' | 'allowPlanDrift' | 'allowPlanDriftReason'>,
    fullTestCompileApproval: FullTestCompileApproval
): Promise<string | null> {
    const { repoRoot, orchestratorRoot, taskId } = request;
    const { selection } = run;
    const admission = await admitCompileScope(scope, request, options.preflightPath);
    const { preflight: { preflightContext: { preflight } }, workspaceSnapshot } = admission;
    const selectionFailure = selectCompileCommands(selection, {
        repoRoot,
        orchestratorRoot,
        taskId,
        preflight,
        workspaceSnapshot,
        declaredCommand: options.compileCommand,
        notApplicableReason: options.compileNotApplicableReason,
        fullTestCompileApproval
    });
    const readinessFailure = checkCompileReadiness(scope, request, {
        admission,
        failure: selectionFailure ?? admission.failure,
        compileNotApplicable: selection.declaration?.kind === 'not_applicable',
        allowPlanDrift: options.allowPlanDrift,
        allowPlanDriftReason: options.allowPlanDriftReason
    });
    if (readinessFailure) return readinessFailure;

    const inputs = selection.commands.length ? compileInputFingerprint(repoRoot, workspaceSnapshot) : undefined;
    run.startTaskSequence = await recordCompileStart(request, scope, admission, selection.commands);
    run.carried = readCarriedCompilePass(orchestratorRoot, taskId, preflight, selection, workspaceSnapshot, inputs, run.startTaskSequence);
    // If inputs drift while the gate is being admitted, fall back to the requested command.
    if (run.carried?.verifiedInputs && inputs !== compileInputFingerprint(repoRoot, workspaceSnapshot)) run.carried = null;
    if (selection.commands.length > 0 && !run.carried) {
        run.commandsStarted = true;
        run.execution = await executeCompileCommands({ commands: selection.commands, repoRoot });
        if (run.execution.exceptionMessage) return run.execution.exceptionMessage;
    }

    const output = checkCompileOutputScope(request, admission);
    run.generatedArtifacts = output.generatedArtifacts;
    if (!output.failure && inputs && (run.carried ? run.carried.verifiedInputs === inputs
        : inputs === compileInputFingerprint(repoRoot, workspaceSnapshot))) run.inputFingerprint = inputs;
    if (!output.failure && workspaceSnapshot.changed_files.length) {
        run.stubSignals = scanCompileStubSignals(repoRoot, workspaceSnapshot);
    }
    return output.failure;
}
