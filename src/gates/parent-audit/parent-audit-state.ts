import * as parentProofs from '../task-audit/task-audit-summary-parent-obligation-proofs';
import * as parentGraph from './parent-audit-graph';
import * as inspection from './parent-audit-inspection';
import type { NativeAutoCloseContext, ParentAutoCloseInspection, ParentInspection, ParentInspectionContext } from './parent-audit-inspection';
import type { ParentAuditReads } from './parent-audit-types';

export type { NativeAutoCloseContext, NativeParentProof } from './parent-audit-inspection';
export const { assertCompletionPublicationNotRevoked } = inspection;

/** Readers for parent inspection and task audits started from a public entry point. */
export const parentAuditReads: ParentAuditReads = { graph: parentGraph, proofs: parentProofs, readRegisteredParentObligations };

export function inspectParentAutoClose(root: string, taskId: string, context: NativeAutoCloseContext = {}): ParentAutoCloseInspection {
    return inspection.inspectParentAutoClose(parentAuditReads, root, taskId, context);
}

export function inspectParentCompletion(root: string, taskId: string, context: ParentInspectionContext = {}): ParentInspection | null {
    return inspection.inspectParentCompletion(parentAuditReads, root, taskId, context);
}

export function readRegisteredParentObligations(root: string, taskId: string, ownLifecycleAudit = false,
    acceptedSiblingWorktreePaths?: ReadonlySet<string>): parentProofs.NativeParentObligationProofs | null {
    return inspection.readRegisteredParentObligations(parentAuditReads, root, taskId, ownLifecycleAudit, acceptedSiblingWorktreePaths);
}
