import { createHash } from 'node:crypto';
import { isNamedTestScript } from '../../core/file-role-bindings';
import { isPlainRecord } from '../../core/records';
import { redactSecretText } from '../../core/redaction';
import type { ResolvedClassificationConfig } from '../preflight/classify-change';
import { resolveReviewReuseClassificationConfig } from '../review-reuse/review-reuse';
import { categorizeFile } from './review-remediation-file-category';

/** Authenticate the preflight and preserve existing protected source and artifact categories. */
export function resolveRemediationTaskRoleConfig(options: {
    repoRoot: string;
    taskId: string;
    preflightText: string;
    authenticatedPreflightHashes: readonly string[];
    config: ResolvedClassificationConfig;
}): ResolvedClassificationConfig {
    const text = options.preflightText;
    if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > 1024 * 1024
        || redactSecretText(text) !== text) throw new Error('remediation task-role preflight is invalid or cannot be safely retained.');
    const hash = createHash('sha256').update(text, 'utf8').digest('hex');
    if (!options.authenticatedPreflightHashes.includes(hash)) throw new Error('remediation task-role preflight is not authenticated.');
    const preflight: unknown = JSON.parse(text);
    if (!isPlainRecord(preflight) || preflight.task_id !== options.taskId
        || !Array.isArray(preflight.declared_test_paths)
        || preflight.declared_test_paths.some((file) => typeof file !== 'string')) {
        throw new Error('remediation task-role preflight does not contain this task’s declared test paths.');
    }
    const declaredTestPaths = (preflight.declared_test_paths as string[]).filter((filePath) => {
        const prior = categorizeFile({ filePath, operation: 'modified', changedLines: 1,
            lineDeltaUnavailableReason: null, baselineStatus: 'text', currentStatus: 'text',
            testPathRegexes: options.config.test_trigger_regexes, fileRoles: options.config.file_roles,
            structuralPatterns: [], structuralThreshold: options.config.test_refactor_changed_lines_threshold });
        const declaredTestScript = prior.reason === 'path is production runtime source'
            && isNamedTestScript(filePath);
        return prior.category !== 'generated_churn'
            && (prior.category !== 'production' || declaredTestScript || prior.reason === 'reviewable task source uses the generic production fallback')
            && !(prior.category === 'global' && prior.reason === 'path is runtime or tool configuration');
    });
    return resolveReviewReuseClassificationConfig({ ...preflight, declared_test_paths: declaredTestPaths }, options.repoRoot, options.config);
}
