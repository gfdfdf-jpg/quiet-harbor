import * as path from 'node:path';

import { createTaskTestScopeMatcher, declaredFileRole, normalizeFileRoleBindings } from '../../core/file-role-bindings';
import { intermediateInvocationIdentity, intermediateSourcePathKey, type IntermediateSelectionBinding } from '../../core/intermediate-selected-cases';
import { readValidationFile, validationDigest } from '../../core/project-validation-identity';
import { isPlainRecord } from '../../core/records';
import { declaredValidationCommandTargets, genericBoundCommandTargets } from '../../core/task-validation-plan';
import { readImmutableValidationEventSnapshot } from '../project-validation/attempt-evidence';
import { validationPaths } from '../project-validation/authority';
import { normalizePath } from '../shared/helpers';
import { MAX_NATIVE_PREFLIGHT_BYTES } from './bound-intermediate-record';
import { isFocusedReviewTestPath } from './focused-intermediate-events';
import type { FocusedIntermediateEvidenceEntry } from './focused-intermediate-evidence';
import { readIntermediateEvidence } from './focused-intermediate-scan';
import type { ValidationEventSnapshot } from './focused-intermediate-window';
import { readPolicyValidationCarry } from './policy-validation-carry';

function readPreflightFile(repoRoot: string, current: ValidationEventSnapshot) {
    return readValidationFile(repoRoot, normalizePath(path.relative(repoRoot, current.preflight_path)), MAX_NATIVE_PREFLIGHT_BYTES);
}

function readTriggerPolicy(preflight: Record<string, unknown>): Record<string, unknown> {
    const snapshot = isPlainRecord(preflight.profile_policy_snapshot) ? preflight.profile_policy_snapshot : {};
    return isPlainRecord(snapshot.review_trigger_policy) ? snapshot.review_trigger_policy : {};
}

function declaredTestPaths(preflight: Record<string, unknown>): string[] {
    return Array.isArray(preflight.declared_test_paths) ? preflight.declared_test_paths.map(String) : [];
}

/** Every actual test operand of the invocation; scope relevance cannot erase any of them. */
function actualTestTargets(entry: FocusedIntermediateEvidenceEntry, selection: IntermediateSelectionBinding['before'],
    preflight: Record<string, unknown>): string[] {
    const policy = readTriggerPolicy(preflight);
    const roles = normalizeFileRoleBindings(policy.file_roles);
    const testPatterns = Array.isArray(policy.test_path_regexes)
        ? policy.test_path_regexes.filter((pattern): pattern is string => typeof pattern === 'string') : [];
    const matchesTaskTest = createTaskTestScopeMatcher(testPatterns, roles, declaredTestPaths(preflight));
    const isTest = (source: string): boolean => {
        const role = declaredFileRole(source, roles);
        return matchesTaskTest(source) || !role && !testPatterns.length && isFocusedReviewTestPath(source);
    };
    // Directory/config operands remain captured for semantic review. Only declared source
    // files are targets; a directory name cannot establish or negate their execution.
    if ((selection.unobserved_operands ?? []).some(isTest)) return [];
    const targetPaths = [...entry.focused_test_paths, ...selection.cases.map(item => item.source),
        ...selection.sources.filter(source => isTest(source.path))
            .map(source => source.path)];
    const allTargets = new Map<string, string>();
    for (const target of targetPaths) if (!allTargets.has(intermediateSourcePathKey(target)))
        allTargets.set(intermediateSourcePathKey(target), target);
    return [...allTargets.values()];
}

function readCurrentNativeFocusedCommandFromSnapshot(repoRoot: string, taskId: string,
    command: string, current: ValidationEventSnapshot): FocusedIntermediateEvidenceEntry | null {
    try {
        const file = readPreflightFile(repoRoot, current);
        if (file.identity.sha256 !== current.preflight_sha256) return null;
        const preflight: unknown = JSON.parse(file.bytes.toString('utf8'));
        if (!isPlainRecord(preflight) || !Array.isArray(preflight.changed_files)
            || !preflight.changed_files.every(item => typeof item === 'string')) return null;
        const paths = validationPaths(repoRoot, taskId);
        const carry = readPolicyValidationCarry(repoRoot, taskId, current);
        const evidence = readIntermediateEvidence({ repoRoot, taskId,
            reviewsRoot: path.join(repoRoot, path.dirname(paths.timeline), '../reviews'),
            eventsRoot: path.join(repoRoot, path.dirname(paths.timeline)), changedFiles: preflight.changed_files,
            additionalTargetPaths: declaredTestPaths(preflight),
            expectedPreflightPath: current.preflight_path, expectedPreflightSha256: current.preflight_sha256,
            expectedScopeContentSha256: current.scope_content_sha256,
            ...(carry ? { minimumTaskSequenceExclusive: carry.source_preflight_sequence } : {}) }, false, carry ? undefined : current);
        const identity = intermediateInvocationIdentity(command);
        const entry = evidence.entries.find(item => item.selected_case_binding && item.focused_test_paths.length > 0
            && identity !== null && intermediateInvocationIdentity(item.command) === identity);
        let focusedEntry = entry;
        if (entry?.selected_case_binding) {
            const targets = actualTestTargets(entry, entry.selected_case_binding.before, preflight);
            if (targets.length === 0) return null;
            focusedEntry = { ...entry, focused_test_paths: targets };
        }
        if (readImmutableValidationEventSnapshot(repoRoot, taskId).timeline_sha256 !== current.timeline_sha256) return null;
        return focusedEntry ?? null;
    } catch { return null; }
}

/** A failed native attempt still declares literal targets. Its signed metadata is syntax authority
 * only: neither missing payloads nor an observed failure can supply successful execution evidence. */
function readCurrentNativeFocusedDeclaration(command: string, current: ValidationEventSnapshot): string[] {
    try {
        const identity = intermediateInvocationIdentity(command);
        if (!identity) return [];
        const attempts = current.events.filter(event => ['INTERMEDIATE_COMMAND_STARTED', 'INTERMEDIATE_COMMAND_RUN',
            'TEST_FIRST_EXPECTED_FAILURE_RECORDED'].includes(event.event_type)
            && Number(event.integrity?.task_sequence) > current.preflight_sequence
            && intermediateInvocationIdentity(event.details?.command) === identity);
        const latest = attempts.at(-1), details = latest?.details;
        const envelope = latest as Record<string, unknown> | undefined;
        if (!latest || envelope?.actor !== 'gate' || latest.event_type !== 'INTERMEDIATE_COMMAND_RUN' || !isPlainRecord(details)
            || !['FAIL', 'FAILED'].includes(String(envelope.outcome)) || !(Number(details.exit_code) > 0)
            || details.timed_out === true || details.cancelled === true || details.output_truncated !== false
            || details.termination_signal != null || details.output_sink_error !== undefined
            || details.preflight_sha256 !== current.preflight_sha256
            || details.scope_content_sha256_before !== current.scope_content_sha256
            || details.scope_content_sha256_after !== current.scope_content_sha256) return [];
        const starts = attempts.filter(event => event.event_type === 'INTERMEDIATE_COMMAND_STARTED'
            && event.details?.execution_id === details.execution_id);
        const binding = isPlainRecord(details.selected_case_binding) ? details.selected_case_binding : null;
        if (starts.length !== 1 || !binding || starts[0].details?.artifact_path !== details.artifact_path
            || validationDigest(starts[0].details?.selected_case_selection) !== validationDigest(binding.before)
            || Number(starts[0].integrity?.task_sequence) >= Number(latest.integrity?.task_sequence)) return [];
        return genericBoundCommandTargets(command, binding, current.changed_files);
    } catch { return []; }
}

/** Without a native attempt, the command's literal operands still name changed or declared task tests. */
function readScopeDeclaredTargets(repoRoot: string, command: string, current: ValidationEventSnapshot): string[] {
    const preflight: unknown = JSON.parse(readPreflightFile(repoRoot, current).bytes.toString('utf8'));
    if (!isPlainRecord(preflight)) return [];
    const policy = readTriggerPolicy(preflight);
    const isTest = createTaskTestScopeMatcher(Array.isArray(policy.test_path_regexes) ? policy.test_path_regexes.map(String) : [],
        normalizeFileRoleBindings(policy.file_roles), declaredTestPaths(preflight));
    return declaredValidationCommandTargets(command, [...new Set([...current.changed_files.filter(isTest),
        ...declaredTestPaths(preflight)])]);
}

/** Share the existing authenticated snapshot: failed declarations add no scope/Git inspection. */
export function readCurrentNativeFocusedObservation(repoRoot: string, taskId: string, command: string): {
    entry: FocusedIntermediateEvidenceEntry | null; declaredTargets: string[];
} {
    try {
        const current = readImmutableValidationEventSnapshot(repoRoot, taskId);
        const entry = readCurrentNativeFocusedCommandFromSnapshot(repoRoot, taskId, command, current);
        let declaredTargets = entry ? [] : readCurrentNativeFocusedDeclaration(command, current);
        if (!entry && !declaredTargets.length) declaredTargets = readScopeDeclaredTargets(repoRoot, command, current);
        if (declaredTargets.length && (readPreflightFile(repoRoot, current).identity.sha256 !== current.preflight_sha256
            || readValidationFile(repoRoot, validationPaths(repoRoot, taskId).timeline, MAX_NATIVE_PREFLIGHT_BYTES).identity.sha256
                !== current.timeline_sha256)) return { entry: null, declaredTargets: [] };
        return { entry, declaredTargets };
    } catch { return { entry: null, declaredTargets: [] }; }
}

/** Only current authenticated observations can supply a symbolic focused target to command syntax inspection. */
export function readCurrentNativeFocusedCommand(repoRoot: string, taskId: string,
    command: string): FocusedIntermediateEvidenceEntry | null {
    return readCurrentNativeFocusedObservation(repoRoot, taskId, command).entry;
}
