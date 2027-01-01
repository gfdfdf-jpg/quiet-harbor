import { isTestScopePath } from '../../../../core/file-role-bindings';
import { scanTaskStubSignals, type TaskStubSignal } from '../../../../core/task-stub-signals';
import { readTaskScopeDiff } from '../../../../gates/preflight/build-scoped-diff';
import { getClassificationConfig } from '../../../../gates/preflight/classify-change-config';
import { isSafeOrdinaryDocumentationPath } from '../../../../gates/preflight/classify-change-doc-safety';

/** Stub markers in the task diff, outside tests and ordinary documentation. */
export function scanCompileStubSignals(repoRoot: string, scope: Parameters<typeof readTaskScopeDiff>[1]): TaskStubSignal[] {
    const config = getClassificationConfig(repoRoot);
    return scanTaskStubSignals(readTaskScopeDiff(repoRoot, scope).filter(({ filePath }) =>
        !isTestScopePath(filePath, config.test_trigger_regexes, config.file_roles)
        && !isSafeOrdinaryDocumentationPath(filePath, config)));
}
