import type { RecordedWorkInput } from './walk-recorded-work';
import type { WalkRemediationStep } from './walk-remediation-script';
import type { WalkFixtureDescriptor } from './walk-fixture';
import type { ArtifactRead, SweepInjection } from './walk-sweep';
import type { EconomyFacts } from './walk-economy';
import type { BoundedRetry } from './walk-dispatch-guard';
import type { NextStepMeasurement } from '../../../../src/core/next-step-measurement';
import type { resolveNextStep } from '../../../../src/gates/next-step';
import type { DiagnosticRecord } from '../../../../scripts/node-foundation/diagnose-next-step';
import type { ReviewFindingsReport } from '../../../../src/gates/review/review-findings-schema';

export const WALK_TASK_ID = 'T-WALK';

export interface WalkEdit {
    path: string;
    append: string;
    replace?: { before: string; after: string };
}

/** What goes wrong during a walk; each one happens once. */
export type WalkDisturbance =
    | { kind: 'fail-compile' }
    | { kind: 'fail-full-suite' }
    | { kind: 'repeat-command'; gate: string }
    | { kind: 'late-edit'; gate: string; edit: WalkEdit }
    | { kind: 'broken-report'; lane: string }
    | { kind: 'invalid-report-shape'; lane: string }
    | { kind: 'missing-report-semantics'; lane: string }
    | { kind: 'missing-report-category'; lane: string; category: string }
    | { kind: 'fast-reviewer'; lane: string }
    | { kind: 'after-done-edit'; edit: WalkEdit };

/** `medium-and-low`: one MEDIUM and one LOW finding in the same review result. */
export type WalkFindingShape = 'low' | 'medium-and-low';

export interface WalkScenario {
    /** Observe the real navigator before the synthetic agent fills placeholders or chooses an action. */
    inspectNavigation?: (result: ReturnType<typeof resolveNextStep>, steps: readonly WalkStep[]) => void;
    /** Fixed inherited trusted ACL input for a separately calibrated Windows performance fixture. */
    windowsAclInput?: 'inherited-trusted';
    fixture?: WalkFixtureDescriptor;
    taskTitle?: string;
    taskNotes?: string;
    selectionTargets?: string[];
    /** Extra independent oracle, evaluated before the disposable repository is removed. */
    afterCommit?: (repoRoot: string) => void;
    inspectResult?: (repoRoot: string, result: WalkResult) => void | Promise<void>;
    /** Observe the original report for each checkpoint variant before the commit refreshes it. */
    inspectCloseout?: (result: WalkResult) => void;
    preferredOutOfScopeRepair?: boolean;
    /** The agent knows its failed opaque command was broad and chooses the offered reselection. */
    reselectAfterFailure?: boolean;
    id: string;
    testSelectionCommand?: string;
    /**
     * Declares the navigator's concrete report-producing form of the stand's own selection to a simulated toolchain.
     * False when that toolchain cannot run the form; the stand then keeps its explicit choice.
     */
    acceptOfferedSelection?: (repoRoot: string, command: string, explicit: string, taskId: string) => boolean;
    /** Named fixture state with separately measured budgets; never an exemption from growth checks. */
    counterState?: string;
    mode?: 'strict_sequential' | 'parallel_all' | 'test_after_code' | 'code_first_optional';
    requiredLanes?: string[];
    reviewOrder?: string[];
    edits: WalkEdit[];
    /** Failed attempts per lane: the first N reviews of that lane report a finding. */
    failures?: Partial<Record<string, number>>;
    findingSeverity?: 'high' | 'medium' | 'low';
    findingSeverityByLane?: Record<string, 'high' | 'medium' | 'low'>;
    /** Per lane and attempt (counted across the walk's tasks): that review fails with exactly these findings. */
    findingShapes?: Partial<Record<string, Record<number, WalkFindingShape>>>;
    findingDescription?: string;
    reviewEvidence?: (report: ReviewFindingsReport, contextPath: string) => void;
    failureAttempts?: Record<string, number[]>;
    customLane?: boolean;
    /** The fixture project has the code review capability switched off; its setup writes that configuration. */
    codeReviewSwitchedOff?: boolean;
    /** Native complete-reviewer-launch may leave invocation recording to the next command. */
    separateReviewInvocation?: boolean;
    /** The original reviewer cannot be reached after a rejected report. */
    unreachableReviewer?: boolean;
    reviewerAttestation?: 'provider' | 'controller' | 'provider-no-live-receipt';
    /** The fix written after each failed review. */
    fix?: WalkEdit[];
    /** Explicit repairs keyed by the failed lane and attempt, including mixed production/test sequences. */
    remediationSequence?: readonly WalkRemediationStep[];
    disturbances?: WalkDisturbance[];
    /** Validation adapters compare process windows with real filesystem timestamps. */
    wallClockReports?: boolean;
    /** Fresh reviewer launches per lane the review contract requires. */
    expectedReviews: Record<string, number>;
    /** Launch order and mode derived from the review rule table. */
    expectedModes: string[];
    /** Scripted stack faults also check exact rule-derived counts/modes after the general injection checks. */
    enforceReviewExpectations?: boolean;
    /** A finite scripted fault phase; only fixture injection changes it, never navigator timestamps or commands. */
    progressBoundary?: () => string;
    expectedTaskReviews?: Record<string, string[]>;
    /** Routes the agent must actually visit while continuing to the declared terminal outcome. */
    expectedGates?: string[];
    /** Selected source points, including transient decisions between real native publications. */
    expectedRoutes?: string[];
    /** Gates whose command this scenario makes fail on purpose. */
    expectedFailingGates?: string[];
    profile?: 'free' | 'fast' | 'balanced' | 'strict' | 'docs-only';
    fullSuitePlacement?: 'after_compile_before_reviews' | 'before_completion' | 'before_test_review';
    dependencyGraph?: { preparation_order: string[]; dependencies: Record<string, string[]> };
    /** Setup before entry, never a mutation of the source checkout. */
    setup?: (repoRoot: string) => void;
    /** Operator configuration before agent-init freezes the fixture's installation. */
    configure?: (repoRoot: string) => void;
    tryFollowUpDelta?: boolean;
    /** Family-specific agent actions. Gate evidence is created by the real commands, never fabricated. */
    prepare?: (repoRoot: string, steps: readonly WalkStep[], run: (argv: string[]) => Promise<void>) => Promise<void>;
    /** Inspect a linked child after native parent preparation; commands retain their printed task identity. */
    inspectTask?: (steps: readonly WalkStep[]) => string;
    act?: (repoRoot: string, gate: string | null, steps: readonly WalkStep[],
        run: (argv: string[], expectedExitCode?: number) => Promise<void>) => Promise<boolean>;
    /** The scenario executes one RED gate per declared invocation instead of the suggested single-command placeholder. */
    agentExecutesRed?: boolean;
    /** Run a printed command in an externally controlled native owner instead of awaiting it in-process. */
    execute?: (repoRoot: string, step: WalkStep) => Promise<boolean>;
    /** Always stop external owners before removing their disposable repository, including on failure. */
    cleanup?: (repoRoot: string) => Promise<void>;
    /** Explicit fault injection in a family scenario, reported separately from ordinary work calibration. */
    disturbanceReason?: string;
    expectedBlockedGate?: string | null;
    /** Default: WAITING_FOR_OPERATOR. */
    expectedTerminalStatus?: 'WAITING_FOR_OPERATOR' | 'READY' | 'DECOMPOSED';
    expectedGuidance?: RegExp;
    expectedDoneGuidance?: RegExp;
    trackedFiles?: number;
    injection?: SweepInjection;
    /** Explicit number of distinct policy changes the modeled operator agrees to adopt. Default: one. */
    approvedPolicyAdoptions?: number;
    foreignTask?: boolean;
    /** The planned file of that task; a file outside the scenario's edits by default. */
    foreignFile?: string;
    qualityRework?: boolean;
    /** The user approves the new review cycle a write after REVIEW_GATE_PASSED needs; otherwise the agent reverts. */
    approveReviewRestart?: boolean;
    /** Before reverting, the agent runs that restart without the approval options (the gate must refuse). */
    tryRestartWithoutApproval?: boolean;
    /** The modeled reviewer runs the required read-only self-check of its launch handoff before returning. */
    reviewerSelfCheck?: boolean;
    returnReviewOnStdin?: boolean;
    /** Declared bounded retries: the same gate and argv at an unchanged semantic state may be dispatched again after a failed attempt. */
    boundedRetries?: readonly BoundedRetry[];
}

export interface WalkStep {
    index: number;
    taskId?: string;
    counterState?: string;
    counterVariant?: 'repair-handoff' | 'restored-pair' | 'failed-test-checklist' | 'review-follow-up';
    gate: string | null;
    status: string;
    command: string | null;
    navigatorMs: number;
    commandMs: number;
    exitCode: number | null;
    output: string;
    reason: string;
    taskEvents: number;
    /** Independently inspected, distinct timeline inputs; never derived from the counted passes. */
    timelineInput?: { events: number; bytes: number; files: string[]; envelopeBytes?: number; envelopeFiles?: string[];
        tasks?: Array<{ file: string; events: WalkResult['events']; error?: string }>; error?: string };
    recordedWorkInput?: RecordedWorkInput;
    eventReadError?: string;
    effectReinspection?: true;
    workspaceSha256: string;
    measurement: NextStepMeasurement | null;
    diagnostic?: DiagnosticRecord;
    routes?: string[];
    route?: string;
    coreMs?: number;
    outsideCoreMs?: number;
    cpuProfile?: string;
    threw?: boolean;
    reads?: ArtifactRead[];
    disturbances?: string[];
    /** The agent reverted its write after REVIEW_GATE_PASSED, as next-step asked. */
    reverted?: boolean;
    /** The modeled reviewer's required self-check before it returned its report. */
    reviewerSelfCheck?: { lane: string; command: string; exitCode: number; stateUnchanged: boolean; output: string };
    /** The synthetic user approved a new review cycle after such a write. */
    userApproval?: boolean;
    /** The restart the agent tried without the user's approval, and the gate's answer. */
    unapprovedRestart?: { command: string; exitCode: number; output: string; threw?: boolean };
    reusedPrefix?: boolean;
    repeatedCommand?: { command: string; exitCode: number; output: string; threw?: boolean; ms: number; stateUnchanged?: boolean };
    /** The real gate the agent ran instead of this step's command, and its answer. */
    wrongGate?: { gate: string; command: string; exitCode: number; output: string; threw?: boolean; uncaught: boolean; ms: number };
    effectResult?: { gate: string | null; status: string; route: string; routes: string[]; reason: string };
    preparation?: Array<{ command: string; output: string }>;
}

export type WalkOutcome = 'done' | 'blocked' | 'dead_end' | 'loop' | 'step_limit' | 'agent_stuck' | 'exception';

export interface WalkReview {
    taskId?: string;
    lane: string;
    mode: string;
    /** Step that launched the reviewer. A launch at or after the injection step ran after the disturbance. */
    step?: number;
    /** Step when this reviewer returned; null while the launched reviewer is still open. */
    completed?: number | null;
}

export interface WalkResult {
    /** Independent replay: coverage stays on this record; budget reduction uses this native trace. */
    nativeBudget?: WalkResult;
    pairedElapsedMs?: number;
    scenarioId: string;
    counterState?: string;
    outcome: WalkOutcome;
    detail: string;
    steps: WalkStep[];
    reviewsByLane: Record<string, number>;
    reviews: WalkReview[];
    events: Array<{ type: string; details: Record<string, unknown> }>;
    eventReadError?: string;
    elapsedMs?: number;
    trackedFiles?: number;
    sweep?: { seed: number; baseline: string; step: number; disturbances: string[]; applied: string[]; economy?: EconomyFacts;
        requiredAtDone?: string[]; entryPairLost?: boolean };
    checkpointControl?: { baseline: string; step: number };
    disturbances?: string[];
    /** The scenario's own result oracle ran on this `blocked` outcome and accepted it. The outcome itself stays raw. */
    oracleAcceptedBlock?: true;
}

export interface WalkContext {
    repoRoot: string;
    scenario: WalkScenario;
    steps: WalkStep[];
    reviewsByLane: Record<string, number>;
    reviewerLaunchCommands: Record<string, string>;
    reviews: WalkReview[];
    disturbances: WalkDisturbance[];
    implemented: boolean;
    preservedImplementation?: boolean;
    fixPending: boolean;
    pendingReviewFailure?: { reviewType: string; attempt: number };
    injected: boolean;
    approveInjectedRestart?: boolean;
    policyAdoptionsApproved?: number;
    applied: string[];
    entryPairLost?: boolean;
    qualityReworkApplied: boolean;
    /** Content before the agent's late edits, so it can revert them when next-step asks. null = the file did not exist. */
    lateEditOriginals: Map<string, string | null>;
}
