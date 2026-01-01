import { runGateCliHandler } from './gate-cli-handler';
import {
    runMaterializeFullSuiteRepairTaskCommand,
    runRestoreFullSuiteRepairWipCommand
} from './gate-flows/full-suite/full-suite-repair-task-flow';
import { runFullSuiteRunMarkerRecoveryCommand } from './gate-flows/full-suite/full-suite-run-marker-recovery';
import { runFullSuiteValidationCommand } from './gate-flows/full-suite/full-suite-validation-flow';

export async function handleFullSuiteValidation(gateArgv: string[]): Promise<void> {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--preflight-path': { key: 'preflightPath', type: 'string' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    return runGateCliHandler(gateArgv, defs, runFullSuiteValidationCommand, {
        formatOutput: (result) => result.outputText,
        resolveExitCode: (result) => result.exitCode
    });
}

export async function handleFullSuiteRunMarkerRecovery(gateArgv: string[]): Promise<void> {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--preflight-path': { key: 'preflightPath', type: 'string' },
        '--artifact-path': { key: 'artifactPath', type: 'string' },
        '--clear-dead-marker': { key: 'clearDeadMarker', type: 'boolean' },
        '--operator-confirmed': { key: 'operatorConfirmed', type: 'string' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    return runGateCliHandler(gateArgv, defs, runFullSuiteRunMarkerRecoveryCommand);
}

export async function handleMaterializeFullSuiteRepairTask(gateArgv: string[]): Promise<void> {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--preflight-path': { key: 'preflightPath', type: 'string' },
        '--full-suite-artifact-path': { key: 'fullSuiteArtifactPath', type: 'string' },
        '--reviews-root': { key: 'reviewsRoot', type: 'string' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    return runGateCliHandler(gateArgv, defs, runMaterializeFullSuiteRepairTaskCommand);
}

export async function handleRestoreFullSuiteRepairWip(gateArgv: string[]): Promise<void> {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--full-suite-artifact-path': { key: 'fullSuiteArtifactPath', type: 'string' },
        '--manifest-path': { key: 'manifestPath', type: 'string' },
        '--child-task-id': { key: 'childTaskId', type: 'string' },
        '--reviews-root': { key: 'reviewsRoot', type: 'string' },
        '--dry-run': { key: 'dryRun', type: 'boolean' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    return runGateCliHandler(gateArgv, defs, runRestoreFullSuiteRepairWipCommand);
}
