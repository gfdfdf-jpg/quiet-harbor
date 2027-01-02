import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { contentValidationIdentity, readValidationFile, validationDigest } from '../../core/project-validation-identity';
import { readRequiredValidationInputs } from './task-plan-diagnostics';

/** Only an approved list of exact inputs can narrow a required command's freshness check. */
export function requiredInputDigest(repoRoot: string, taskId: string, command: string): string | undefined {
    try {
        const paths = readRequiredValidationInputs(repoRoot, taskId, command);
        if (!paths?.length) return;
        let remaining = 64 * 1024 * 1024;
        const files = paths.map(file => {
            const { identity } = readValidationFile(repoRoot, file, remaining);
            remaining -= identity.size;
            return { ...contentValidationIdentity(identity), mode: lstatSync(join(repoRoot, file)).mode };
        });
        return validationDigest({ taskId, command, files });
    } catch { return undefined; }
}
