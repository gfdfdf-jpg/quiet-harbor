import * as fs from 'node:fs';
import { readInvocationTextFile } from '../../core/invocation-file-observation';
import { normalizeReviewCycleGuardConfig } from '../../core/review-cycle-guard';
import { resolveCompiledReviewDependencyGraphFromPreflight } from '../../core/review-dependency-graph';
import {
    loadReviewExecutionPolicyConfig,
    resolveReviewExecutionPolicyModeFromPreflight,
    type EffectiveReviewExecutionPolicyMode
} from '../../core/review-execution-policy';
import { loadFullSuiteValidationConfig, resolveWorkflowConfigPath } from '../full-suite/full-suite-validation';
import type { TaskCycleBindingSnapshot } from '../task-events-summary/task-events-summary';
import type { TaskAuditEvent } from './task-audit-summary-lifecycle';
import { readReviewExecutionPolicyModeFromCurrentCycleTimeline } from './task-audit-summary-review-timing-audit';

/** Live workflow configuration. Recorded cycle evidence takes precedence wherever it exists. */
export interface AuditWorkflowSettings {
    fullSuiteValidationEnabled: boolean;
    reviewExecutionPolicyMode: EffectiveReviewExecutionPolicyMode;
    reviewCycleExcludedReviewTypes: string[];
}

function readReviewCycleExcludedReviewTypes(repoRoot: string): string[] {
    const configPath = resolveWorkflowConfigPath(repoRoot);
    if (!fs.existsSync(configPath) || !fs.statSync(configPath).isFile()) {
        return normalizeReviewCycleGuardConfig(undefined).excluded_review_types;
    }
    let rawConfig: unknown;
    try {
        rawConfig = JSON.parse(readInvocationTextFile(configPath));
    } catch {
        return normalizeReviewCycleGuardConfig(undefined).excluded_review_types;
    }
    const config = rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig)
        ? rawConfig as Record<string, unknown>
        : {};
    return normalizeReviewCycleGuardConfig(config.review_cycle_guard).excluded_review_types;
}

export function readAuditWorkflowSettings(repoRoot: string): AuditWorkflowSettings {
    return {
        fullSuiteValidationEnabled: loadFullSuiteValidationConfig(repoRoot).enabled,
        reviewExecutionPolicyMode: loadReviewExecutionPolicyConfig(repoRoot).mode,
        reviewCycleExcludedReviewTypes: readReviewCycleExcludedReviewTypes(repoRoot)
    };
}

export function resolveAuditedReviewPolicy(options: {
    repoRoot: string;
    preflight: Record<string, unknown> | null;
    events: TaskAuditEvent[];
    currentCycle: TaskCycleBindingSnapshot | null;
    liveMode: EffectiveReviewExecutionPolicyMode;
}): {
    mode: EffectiveReviewExecutionPolicyMode;
    dependencyGraph: ReturnType<typeof resolveCompiledReviewDependencyGraphFromPreflight> | null;
} {
    const { preflight } = options;
    if (!preflight) {
        return { mode: readReviewExecutionPolicyModeFromCurrentCycleTimeline(options.events, options.currentCycle, options.repoRoot)
            || options.liveMode, dependencyGraph: null };
    }
    const mode = resolveReviewExecutionPolicyModeFromPreflight(preflight);
    return { mode, dependencyGraph: resolveCompiledReviewDependencyGraphFromPreflight(preflight, mode) };
}
