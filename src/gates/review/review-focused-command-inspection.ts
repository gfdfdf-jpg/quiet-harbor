import { splitCommandLine } from '../../core/command-line';
import { inspectRecipeFocusedCommand } from '../project-validation/focused';
import { readCurrentNativeFocusedObservation } from './current-native-focused-command';
import { focusedCommandHasValidationRunner, getFocusedCommandTokens, getFocusedRuntimeInvocation, normalizeFocusedTargetPath,
    parseFocusedCommandOptions, REVIEWER_DIRECT_TEST_TARGET_PATTERN, REVIEWER_GENERIC_RUNTIME_PATTERN } from './review-focused-command-invocation';
import { authenticatedFocusedCommandViolation, getUnsafeFocusedCommandReason } from './review-focused-command-safety';
import { parseFocusedCommandTargets } from './review-focused-command-targets';

function getFocusedCommandTargetTokens(command: string, repoRoot?: string): string[] {
    return parseFocusedCommandTargets(command, repoRoot).targets;
}

function focusedCommandHasConcreteTarget(command: string, repoRoot?: string): boolean {
    const parsedTargets = parseFocusedCommandTargets(command, repoRoot);
    return parsedTargets.targets.length > 0 && parsedTargets.invalidPositionalTokens.length === 0;
}

function focusedCommandExecutesValidation(command: string, repoRoot?: string): boolean {
    return focusedCommandHasValidationRunner(command)
        && focusedCommandHasConcreteTarget(command, repoRoot);
}

export function inspectReviewerFocusedValidationCommand(command: string, repoRoot?: string, taskId?: string): {
    syntax_supported: boolean;
    target: string | null;
    targets?: string[];
    process_passed?: false;
    violations: string[];
} {
    const violations: string[] = [];
    const observation = repoRoot && taskId ? readCurrentNativeFocusedObservation(repoRoot, taskId, command) : null;
    const native = observation?.entry;
    if (native) {
        const unsafe = authenticatedFocusedCommandViolation(command, getFocusedCommandTokens(command));
        return { syntax_supported: !unsafe, target: unsafe ? null : native.focused_test_paths[0],
            ...(native.focused_test_paths.length > 1 ? { targets: unsafe ? [] : native.focused_test_paths } : {}),
            violations: unsafe ? [`Reviewer focused self-validation must not ${unsafe}.`] : [] };
    }
    const declaredTargets = observation?.declaredTargets ?? [];
    if (declaredTargets.length) {
        const unsafe = authenticatedFocusedCommandViolation(command, getFocusedCommandTokens(command));
        return { syntax_supported: !unsafe, target: unsafe ? null : declaredTargets[0],
            ...(declaredTargets.length > 1 ? { targets: unsafe ? [] : declaredTargets } : {}), process_passed: false,
            violations: unsafe ? [`Reviewer focused self-validation must not ${unsafe}.`] : [] };
    }
    if (repoRoot && taskId) {
        let tokens: string[];
        try { tokens = splitCommandLine(command); } catch (error) {
            return { syntax_supported: false, target: null, violations: [String(error)] };
        }
        const recipe = inspectRecipeFocusedCommand(repoRoot, taskId, tokens);
        if (recipe) {
            const unsafe = authenticatedFocusedCommandViolation(command, tokens);
            const reasons = [...recipe.violations, ...(unsafe ? [`Reviewer focused self-validation must not ${unsafe}.`] : [])];
            return { syntax_supported: reasons.length === 0, target: reasons.length === 0 ? recipe.target : null,
                ...('targets' in recipe && recipe.targets ? { targets: reasons.length === 0 ? recipe.targets : [] } : {}), violations: reasons };
        }
    }
    const unsafeReason = getUnsafeFocusedCommandReason(command);
    if (unsafeReason) {
        violations.push(`Reviewer focused self-validation must not ${unsafeReason}.`);
    }
    const executesValidation = focusedCommandExecutesValidation(command, repoRoot);
    if (!executesValidation) {
        violations.push('Reviewer focused self-validation must execute a focused test or validation command rather than only inspect or print a prospective target.');
    }
    return {
        syntax_supported: violations.length === 0,
        target: executesValidation ? getFocusedCommandTargetTokens(command, repoRoot)[0] : null,
        ...(executesValidation && getFocusedCommandTargetTokens(command, repoRoot).length > 1
            ? { targets: getFocusedCommandTargetTokens(command, repoRoot) } : {}),
        violations
    };
}

export function focusedCommandExecutesMarkerTarget(command: string, markerTarget: string, repoRoot?: string, taskId?: string): boolean {
    const normalizedTarget = normalizeFocusedTargetPath(markerTarget);
    const observation = repoRoot && taskId ? readCurrentNativeFocusedObservation(repoRoot, taskId, command) : null;
    if (observation && (observation.entry || observation.declaredTargets.length > 0)) {
        const inspection = inspectReviewerFocusedValidationCommand(command, repoRoot, taskId);
        return inspection.syntax_supported && (inspection.targets ?? [inspection.target]).includes(normalizedTarget);
    }
    if (repoRoot && taskId && inspectRecipeFocusedCommand(repoRoot, taskId, getFocusedCommandTokens(command))) {
        const inspection = inspectReviewerFocusedValidationCommand(command, repoRoot, taskId);
        return inspection.syntax_supported && (inspection.targets ?? [inspection.target]).includes(normalizedTarget);
    }
    const parsedTargets = parseFocusedCommandTargets(command, repoRoot);
    if (
        parsedTargets.targets.length === 0
        || parsedTargets.invalidPositionalTokens.length > 0
        || !parsedTargets.targets.includes(normalizedTarget)
    ) {
        return false;
    }
    const tokens = getFocusedCommandTokens(command);
    const invocation = getFocusedRuntimeInvocation(tokens);
    const programIndex = parseFocusedCommandOptions(tokens).programIndex;
    const moduleRunner = invocation.hasValidationRunner
        && invocation.runnerTokenIndexes.some((index) => tokens[index] === '-m');
    const directTarget = normalizeFocusedTargetPath(tokens[0] || '') === normalizedTarget
        || (REVIEWER_GENERIC_RUNTIME_PATTERN.test(tokens[0] || '')
            && !invocation.nodeValidationMode && !moduleRunner
            && normalizeFocusedTargetPath(tokens[programIndex] || '') === normalizedTarget);
    if (directTarget && (!/\.(?:[cm]?[jt]sx?|py|rb|php|sh|ps1)$/iu.test(normalizedTarget)
        || !REVIEWER_DIRECT_TEST_TARGET_PATTERN.test(normalizedTarget))) return false;
    return focusedCommandHasValidationRunner(command);
}
