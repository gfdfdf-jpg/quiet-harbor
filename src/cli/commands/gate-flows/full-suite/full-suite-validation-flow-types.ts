import type { FullSuiteValidationCycleBinding } from '../../../../gates/full-suite/full-suite-validation';

export interface FullSuiteValidationCommandOptions {
    taskId?: unknown;
    preflightPath?: unknown;
    repoRoot?: unknown;
}

export interface FullSuiteValidationCommandResult {
    outputText: string;
    exitCode: number;
}

/** The task cycle one validation run belongs to and where its evidence is published. */
export interface TaskTestEvidenceTarget {
    readonly repoRoot: string;
    readonly taskId: string;
    readonly reviewsRoot: string;
    readonly eventsRoot: string;
    readonly artifactPath: string;
    readonly cycleBinding: FullSuiteValidationCycleBinding;
}
