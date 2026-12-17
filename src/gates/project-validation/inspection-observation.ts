import { AsyncLocalStorage } from 'node:async_hooks';
import * as path from 'node:path';

export interface DeclaredValidationInspectionInputs {
    readonly preflightPath: string;
    readonly recipeIds: readonly string[];
}

const inspectionInputs = new AsyncLocalStorage<Map<string, DeclaredValidationInspectionInputs>>();

/** Collect identities only for diagnostic refusal. Retained workspace and effect checks remain the owner of all writes. */
export function withDeclaredValidationInspectionInputs<T>(
    inputs: Map<string, DeclaredValidationInspectionInputs>, read: () => T
): T {
    return inspectionInputs.run(inputs, read);
}

export function recordDeclaredValidationInspectionInputs(repoRoot: string, paths: readonly string[],
    observation: DeclaredValidationInspectionInputs): void {
    const inputs = inspectionInputs.getStore();
    if (!inputs || !observation.recipeIds.length) return;
    for (const file of paths) inputs.set(path.resolve(repoRoot, file), observation);
}
