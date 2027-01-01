import type { NativeChildSourceAcceptance } from '../task-audit/task-audit-summary-decomposed-parent-proofs';
import * as parentProofs from '../task-audit/task-audit-summary-parent-obligation-proofs';
import * as childSources from './parent-audit-child-sources';
import type { ParentCompletionContract } from './parent-audit-types';

const reads = childSources.bindParentAuditReads(parentProofs);

export const { captureParentSource, parentChildSourceIdentity } = childSources;

export function readAcceptedParentChildren(root: string, contract: ParentCompletionContract,
    acceptedSiblingWorktreePaths?: ReadonlySet<string>): NativeChildSourceAcceptance[] {
    return childSources.readAcceptedParentChildren(reads, root, contract, acceptedSiblingWorktreePaths);
}

export function assertParentWipPreserved(root: string, contract: ParentCompletionContract): void {
    childSources.assertParentWipPreserved(reads, root, contract);
}
