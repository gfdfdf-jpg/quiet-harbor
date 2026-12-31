import { stackReviewRotation, type StackReviewRotation } from './walk-stack-review-scenarios';
import { FIELD_CASE_IDS } from './walk-field-case-ids';
import { STACK_MANIFESTS } from './walk-stack-fixtures';

/**
 * Release stages of one full stand: each a separate run with its own verdict. Every catalogued stack belongs to
 * exactly one stage; stacks outside the four families join the nearest one (native toolchains with Go/Rust, Elixir
 * and Dart with the dynamic-language stage, the unknown stack with the JVM stage). Stack-neutral scenarios (the default
 * TypeScript fixture and field cases on it) run once, in `js-ts`. `all` is the unstaged complete stand.
 */
export const STAND_STAGES: Readonly<Record<string, readonly string[]>> = Object.freeze({
    jvm: Object.freeze(['spring-maven', 'java-gradle', 'kotlin-gradle', 'scala', 'polyglot-maven-ts', 'unknown-quartz']),
    'js-ts': Object.freeze(['node', 'vite-playwright', 'pnpm-nx']),
    'python-go-rust': Object.freeze(['python', 'go', 'rust', 'polyglot-python-go', 'cmake', 'swift']),
    'dotnet-php-ruby': Object.freeze(['dotnet', 'php-phpunit', 'php-laravel', 'ruby', 'elixir', 'dart'])
});
export const NEUTRAL_STAND_STAGE = 'js-ts';
export function standStage(value: string | undefined): string {
    const stage = value || 'all';
    if (stage !== 'all' && !Object.hasOwn(STAND_STAGES, stage)) throw new Error('Unknown stand stage: ' + stage + '; use all or ' + Object.keys(STAND_STAGES).join(', '));
    return stage;
}
/** The stage of a stack ID; null (stack-neutral) belongs to the neutral stage. */
export function standStageOfStack(stack: string | null): string {
    if (stack === null) return NEUTRAL_STAND_STAGE;
    const stage = Object.keys(STAND_STAGES).find(key => STAND_STAGES[key].includes(stack));
    if (!stage) throw new Error('Stack has no stand stage: ' + stack);
    return stage;
}
/** A scenario belongs to a stack when its fixture is that stack's catalogued fixture (generic or adapter mode). */
export function scenarioStandStage(id: string): string {
    // Loaded on use: scenario definitions import report code that imports this plan.
    const { WALK_SCENARIOS } = require('./walk-scenarios') as typeof import('./walk-scenarios');
    const fixture = WALK_SCENARIOS.find(item => item.id === id)?.fixture?.id;
    return standStageOfStack(STACK_MANIFESTS.find(manifest => fixture === manifest.id + '-generic' || fixture === manifest.id + '-auto')?.id ?? null);
}

export function expandWalkSelection(selection: string): string[] {
    return [...new Set(selection.split(',').map(id => id.trim()).filter(Boolean).flatMap(id => id === 'field-cases' ? [...FIELD_CASE_IDS] : [id]))];
}

export type WalkLevel = 'sample' | 'full' | 'sweep';

/** The scenarios a normal test run walks. Larger levels run only when GARDA_SYNTHETIC_WALK_LEVEL asks for them. */
export const SAMPLE_WALK_SCENARIOS: readonly string[] = Object.freeze(['clean-pass', 'test-failed-fixed-in-source', 'stack-unknown-quartz-a7-generic-gate-tour', 'stack-polyglot-maven-ts-a3-generic']);

export interface WalkPlan {
    level: WalkLevel;
    jobs: number;
    only: string[] | null;
    /** Partial sweep: only variants with one of these comma-separated disturbance kinds, after their baselines. */
    disturbance: string | null;
    scenarioIds: string[];
    /** `all`, or one release stage: only its stacks' scenarios (and, for js-ts, the stack-neutral ones) at full. */
    stage: string;
    runSweep: boolean;
    reviewRotation: StackReviewRotation;
    /**
     * Node test timeout. The ordinary discovery sample is a quick liveness run and keeps 30 minutes (a policy test pins
     * it); the stand sets GARDA_SYNTHETIC_WALK_TIMEOUT_MS for its sample because it walks beside the other checks.
     * Explicit levels may take hours.
     */
    timeoutMs: number;
}

/**
 * GARDA_SYNTHETIC_REVIEW_STACKS: `all` (every known stack), `seeded` (the default seeded rotation of three known stacks,
 * plus unknown-quartz and permanent pairs, also at full), or a number N (3..20; deep families at sweep only).
 */
export function reviewStackCount(value: string | undefined): number {
    return value === 'all' ? STACK_MANIFESTS.length - 1 : value === 'seeded' || value === undefined ? 3 : Number(value);
}
/** Deep review families run at full only on explicit request; sweep always runs its rotation. */
export function deepReviewFamiliesAtFull(value: string | undefined): boolean {
    return value === 'all' || value === 'seeded';
}

/** One selection can share checkpoint controls across several whole disturbance kinds. */
export function matchesDisturbanceSelection(selection: string | null, kinds: readonly string[]): boolean {
    return !selection || kinds.some(kind => selection.split(',').includes(kind));
}

/** The ordinary discovery sample is a quick liveness run; a policy test keeps its Node test limit at 30 minutes. */
export const DISCOVERY_SAMPLE_TIMEOUT_MS = 1_800_000;
/** The stand's sample walk shares the machine with every other check and with other work: three hours leave a wide margin. */
export const STAND_SAMPLE_TIMEOUT_MS = 10_800_000;

/**
 * Derives the run from the environment. A discovery run of the whole repository sets none of these variables,
 * so it walks the sample only; `full` and `sweep` (or an explicit selection) need an explicit request.
 */
export function walkRunPlan(env: NodeJS.ProcessEnv, scenarioIds: readonly string[]): WalkPlan {
    const requested = env.GARDA_SYNTHETIC_WALK_LEVEL || 'sample';
    const level = (requested === 'short' ? 'sample' : requested) as WalkLevel;
    if (!['sample', 'full', 'sweep'].includes(level)) throw new Error('Invalid GARDA_SYNTHETIC_WALK_LEVEL: ' + level);
    const jobs = Number(env.GARDA_SYNTHETIC_WALK_JOBS || 1);
    if (!Number.isSafeInteger(jobs) || jobs < 1 || jobs > 24) throw new Error('GARDA_SYNTHETIC_WALK_JOBS must be 1..24');
    const only = env.GARDA_SYNTHETIC_WALK_ONLY ? expandWalkSelection(env.GARDA_SYNTHETIC_WALK_ONLY) : null;
    const unknown = (only ?? []).filter(id => !id.startsWith('sweep-') && !scenarioIds.includes(id));
    if (unknown.length) throw new Error('Unknown scenario selection: ' + unknown.join(', '));
    const sampleTimeoutMs = Number(env.GARDA_SYNTHETIC_WALK_TIMEOUT_MS || DISCOVERY_SAMPLE_TIMEOUT_MS);
    if (!Number.isSafeInteger(sampleTimeoutMs) || sampleTimeoutMs < 1) throw new Error('GARDA_SYNTHETIC_WALK_TIMEOUT_MS must be a positive integer');
    const disturbance = env.GARDA_SYNTHETIC_WALK_DISTURBANCE?.trim() || null;
    if (disturbance && !/^[a-z][a-z-]*(?:,[a-z][a-z-]*)*$/u.test(disturbance)) throw new Error('Invalid GARDA_SYNTHETIC_WALK_DISTURBANCE: ' + disturbance);
    // A disturbance selection walks only the sweep baselines and its variants, not the scenario families.
    const reviewStacks = env.GARDA_SYNTHETIC_REVIEW_STACKS ?? '3';
    const reviewRotation = stackReviewRotation(Number(env.GARDA_SYNTHETIC_SEED ?? 0x6a726461), reviewStackCount(reviewStacks));
    const deepIds = reviewRotation.families.flatMap(family => family.scenarios);
    // A stage splits one full stand by stack; sweep, sample, disturbance and --only keep their own whole-run selection.
    const stage = standStage(env.GARDA_SYNTHETIC_WALK_STAGE);
    if (stage !== 'all' && (level !== 'full' || only || disturbance)) throw new Error('A stand stage selects a full-level run without --only or a disturbance');
    const selected = scenarioIds.filter(id => only ? only.includes(id)
        : !disturbance && (id.startsWith('deep-stack-') ? (level === 'sweep' || deepReviewFamiliesAtFull(reviewStacks) && level === 'full') && deepIds.includes(id)
            : level !== 'sample' || SAMPLE_WALK_SCENARIOS.includes(id)))
        .filter(id => stage === 'all' || scenarioStandStage(id) === stage);
    return { level, jobs, only, disturbance, scenarioIds: selected, stage,
        reviewRotation,
        runSweep: level === 'sweep' && !only || !!disturbance || !!only?.some(id => id.startsWith('sweep-')),
        timeoutMs: level === 'sample' && !only && !disturbance ? sampleTimeoutMs : Infinity };
}
