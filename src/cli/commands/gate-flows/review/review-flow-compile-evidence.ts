import * as fs from 'node:fs';

import type { getWorkspaceSnapshot } from '../../../../gates/compile/compile-gate';
import {
    buildCompileEvidenceDocsOnlyExtensionReadinessFromEvidence
} from '../../../../gates/scope/docs-only-delta-readiness';
import * as gateHelpers from '../../../../gates/shared/helpers';
import {
    getWorkspaceSnapshotCached
} from '../../../../gates/workspace/workspace-snapshot-cache';
import { resolveDefaultReviewsPath } from '../../../gate-cli/gates-artifacts';
import { expandValueList } from '../../../gate-cli/gates-parser';
import { requireResolvedPath } from '../../shared-command-utils';
import { isPlainObject } from '../compile/gate-flow-helpers';

type WorkspaceSnapshot = ReturnType<typeof getWorkspaceSnapshot>;

export interface CompileGateEvidenceResult {
    task_id: string | null;
    evidence_path: string | null;
    evidence_hash: string | null;
    evidence_status: string | null;
    evidence_outcome: string | null;
    evidence_task_id: string | null;
    evidence_preflight_path: string | null;
    evidence_preflight_hash: string | null;
    evidence_source: string | null;
    evidence_scope_detection_source: string | null;
    evidence_scope_include_untracked: boolean | null;
    evidence_scope_authorized_files: string[];
    evidence_scope_changed_files: string[];
    evidence_scope_changed_files_count: number;
    evidence_scope_changed_lines_total: number;
    evidence_scope_changed_files_sha256: string | null;
    evidence_scope_sha256: string | null;
    status: string;
}

export interface CompileScopeDriftResult {
    status: string;
    detection_source: string | null;
    include_untracked: boolean | null;
    current_scope: WorkspaceSnapshot | null;
    evidence_scope_sha256: string | null;
    evidence_changed_files_sha256: string | null;
    evidence_changed_lines_total: number | null;
    violations: string[];
}

export function readCurrentPreflightObject(repoRoot: string, preflightPathValue: string): Record<string, unknown> | null {
    let resolvedPreflightPath: string | null = null;
    try {
        resolvedPreflightPath = gateHelpers.resolvePathInsideRepo(preflightPathValue, repoRoot);
    } catch {
        return null;
    }
    if (!resolvedPreflightPath || !gateHelpers.isPathRealpathInsideRoot(resolvedPreflightPath, repoRoot)) {
        return null;
    }
    try {
        const parsedPreflight = JSON.parse(fs.readFileSync(resolvedPreflightPath, 'utf8'));
        return isPlainObject(parsedPreflight) ? parsedPreflight : null;
    } catch {
        return null;
    }
}

export function getCompileGateEvidence(
    repoRoot: string,
    resolvedTaskId: string | null,
    preflightPathValue: string,
    preflightHashValue: string | null,
    compileEvidencePathValue: string
): CompileGateEvidenceResult {
    const result: CompileGateEvidenceResult = {
        task_id: resolvedTaskId,
        evidence_path: null,
        evidence_hash: null,
        evidence_status: null,
        evidence_outcome: null,
        evidence_task_id: null,
        evidence_preflight_path: null,
        evidence_preflight_hash: null,
        evidence_source: null,
        evidence_scope_detection_source: null,
        evidence_scope_include_untracked: null,
        evidence_scope_authorized_files: [],
        evidence_scope_changed_files: [],
        evidence_scope_changed_files_count: 0,
        evidence_scope_changed_lines_total: 0,
        evidence_scope_changed_files_sha256: null,
        evidence_scope_sha256: null,
        status: 'UNKNOWN'
    };

    if (!resolvedTaskId) {
        result.status = 'TASK_ID_MISSING';
        return result;
    }

    const resolvedEvidencePath = compileEvidencePathValue
        ? requireResolvedPath(
            gateHelpers.resolvePathInsideRepo(compileEvidencePathValue, repoRoot, { allowMissing: true }),
            'CompileEvidencePath'
        )
        : resolveDefaultReviewsPath(repoRoot, `${resolvedTaskId}-compile-gate.json`);
    result.evidence_path = gateHelpers.normalizePath(resolvedEvidencePath);

    if (!gateHelpers.isPathRealpathInsideRoot(resolvedEvidencePath, repoRoot, { allowMissing: true })) {
        result.status = 'EVIDENCE_PATH_OUTSIDE_REPO';
        return result;
    }

    if (!fs.existsSync(resolvedEvidencePath) || !fs.statSync(resolvedEvidencePath).isFile()) {
        result.status = 'EVIDENCE_FILE_MISSING';
        return result;
    }

    result.evidence_hash = gateHelpers.fileSha256(resolvedEvidencePath);

    let evidenceObject: Record<string, unknown>;
    try {
        const parsedEvidence = JSON.parse(fs.readFileSync(resolvedEvidencePath, 'utf8'));
        evidenceObject = isPlainObject(parsedEvidence) ? parsedEvidence : {};
    } catch (_error) {
        result.status = 'EVIDENCE_INVALID_JSON';
        return result;
    }

    result.evidence_task_id = String(evidenceObject.task_id || '');
    result.evidence_status = String(evidenceObject.status || '');
    result.evidence_outcome = String(evidenceObject.outcome || '');
    result.evidence_preflight_path = gateHelpers.normalizePath(String(evidenceObject.preflight_path || ''));
    result.evidence_preflight_hash = String(evidenceObject.preflight_hash_sha256 || '');
    result.evidence_source = String(evidenceObject.event_source || '');
    result.evidence_scope_detection_source = String(evidenceObject.scope_detection_source || '');
    result.evidence_scope_include_untracked = evidenceObject.scope_include_untracked == null ? true : !!evidenceObject.scope_include_untracked;
    result.evidence_scope_changed_files = expandValueList(evidenceObject.scope_changed_files || [], { splitDelimiters: false });
    result.evidence_scope_authorized_files = expandValueList(
        evidenceObject.scope_authorized_files ?? result.evidence_scope_changed_files,
        { splitDelimiters: false }
    );
    result.evidence_scope_changed_files_count = Number.parseInt(String(evidenceObject.scope_changed_files_count || 0), 10) || 0;
    result.evidence_scope_changed_lines_total = Number.parseInt(String(evidenceObject.scope_changed_lines_total || 0), 10) || 0;
    result.evidence_scope_changed_files_sha256 = String(evidenceObject.scope_changed_files_sha256 || '');
    result.evidence_scope_sha256 = String(evidenceObject.scope_sha256 || '');

    if ((result.evidence_task_id || '').trim() !== resolvedTaskId) {
        result.status = 'EVIDENCE_TASK_MISMATCH';
        return result;
    }
    if ((result.evidence_source || '').trim().toLowerCase() !== 'compile-gate') {
        result.status = 'EVIDENCE_SOURCE_INVALID';
        return result;
    }
    if ((result.evidence_preflight_hash || '').trim().toLowerCase() !== String(preflightHashValue || '').trim().toLowerCase()) {
        const currentPreflight = readCurrentPreflightObject(repoRoot, preflightPathValue);
        const docsOnlyExtensionReadiness = currentPreflight
            ? buildCompileEvidenceDocsOnlyExtensionReadinessFromEvidence(repoRoot, evidenceObject, currentPreflight)
            : null;
        if (!docsOnlyExtensionReadiness) {
            result.status = 'EVIDENCE_PREFLIGHT_HASH_MISMATCH';
            return result;
        }
    }
    if (result.evidence_preflight_path) {
        const expectedPreflightPath = gateHelpers.normalizePath(preflightPathValue);
        if (result.evidence_preflight_path.toLowerCase() !== expectedPreflightPath.toLowerCase()) {
            result.status = 'EVIDENCE_PREFLIGHT_PATH_MISMATCH';
            return result;
        }
    }
    if (!result.evidence_scope_detection_source || !result.evidence_scope_changed_files_sha256 || !result.evidence_scope_sha256) {
        result.status = 'EVIDENCE_SCOPE_MISSING';
        return result;
    }
    if ((result.evidence_status || '').trim().toUpperCase() === 'PASSED' && (result.evidence_outcome || '').trim().toUpperCase() === 'PASS') {
        result.status = 'PASS';
        return result;
    }
    result.status = 'EVIDENCE_NOT_PASS';
    return result;
}

export function testCompileScopeDrift(
    repoRoot: string,
    compileEvidence: CompileGateEvidenceResult | null
): CompileScopeDriftResult {
    const result: CompileScopeDriftResult = {
        status: 'UNKNOWN',
        detection_source: null,
        include_untracked: null,
        current_scope: null,
        evidence_scope_sha256: null,
        evidence_changed_files_sha256: null,
        evidence_changed_lines_total: null,
        violations: []
    };

    if (!compileEvidence || !compileEvidence.evidence_scope_detection_source) {
        result.status = 'EVIDENCE_SCOPE_MISSING';
        result.violations.push('Compile gate evidence does not include scope snapshot.');
        return result;
    }

    const snapshot = getWorkspaceSnapshotCached(
        repoRoot,
        compileEvidence.evidence_scope_detection_source,
        !!compileEvidence.evidence_scope_include_untracked,
        compileEvidence.evidence_scope_authorized_files,
        { noCache: true }
    );
    result.status = 'PASS';
    result.detection_source = compileEvidence.evidence_scope_detection_source;
    result.include_untracked = !!compileEvidence.evidence_scope_include_untracked;
    result.current_scope = snapshot;
    result.evidence_scope_sha256 = compileEvidence.evidence_scope_sha256;
    result.evidence_changed_files_sha256 = compileEvidence.evidence_scope_changed_files_sha256;
    result.evidence_changed_lines_total = compileEvidence.evidence_scope_changed_lines_total;

    if (compileEvidence.evidence_scope_sha256 !== snapshot.scope_sha256) {
        result.violations.push('Workspace scope fingerprint changed after compile gate.');
    }
    if (compileEvidence.evidence_scope_changed_files_sha256 !== snapshot.changed_files_sha256) {
        result.violations.push('Workspace changed_files fingerprint differs from compile evidence.');
    }
    if (compileEvidence.evidence_scope_changed_lines_total !== snapshot.changed_lines_total) {
        result.violations.push(
            `Workspace changed_lines_total=${snapshot.changed_lines_total} differs from compile evidence changed_lines_total=${compileEvidence.evidence_scope_changed_lines_total}.`
        );
    }
    if (result.violations.length > 0) {
        result.status = 'DRIFT_DETECTED';
    }
    return result;
}

function getCompileGateEvidenceViolations(
    evidence: CompileGateEvidenceResult,
    resolvedTaskId: string | null
): string[] {
    switch (evidence.status) {
        case 'TASK_ID_MISSING':
            return ['Compile gate evidence cannot be verified: task id is missing.'];
        case 'EVIDENCE_FILE_MISSING':
            return [`Compile gate evidence missing: file not found at '${evidence.evidence_path}'. Run compile-gate first.`];
        case 'EVIDENCE_PATH_OUTSIDE_REPO':
            return [`Compile gate evidence path must resolve inside repo root without symlink or junction escape: ${evidence.evidence_path}.`];
        case 'EVIDENCE_INVALID_JSON':
            return [`Compile gate evidence is invalid JSON at '${evidence.evidence_path}'. Re-run compile-gate.`];
        case 'EVIDENCE_TASK_MISMATCH':
            return [`Compile gate evidence task mismatch. Expected '${resolvedTaskId}', got '${evidence.evidence_task_id}'.`];
        case 'EVIDENCE_SOURCE_INVALID':
            return [`Compile gate evidence source is invalid. Expected 'compile-gate', got '${evidence.evidence_source}'.`];
        case 'EVIDENCE_PREFLIGHT_HASH_MISMATCH':
            return ['Compile gate evidence preflight hash mismatch. Re-run compile-gate for the current preflight artifact.'];
        case 'EVIDENCE_PREFLIGHT_PATH_MISMATCH':
            return [`Compile gate evidence preflight path mismatch. Evidence path='${evidence.evidence_preflight_path}'.`];
        case 'EVIDENCE_SCOPE_MISSING':
            return ['Compile gate evidence is missing scope snapshot fields. Re-run compile-gate.'];
        case 'EVIDENCE_NOT_PASS':
            return [`Compile gate did not pass. Evidence status='${evidence.evidence_status}', outcome='${evidence.evidence_outcome}'.`];
        default:
            return [];
    }
}

function getCompileScopeDriftViolations(scopeDrift: CompileScopeDriftResult | null): string[] {
    if (scopeDrift?.status === 'EVIDENCE_SCOPE_MISSING') {
        return scopeDrift.violations;
    }
    if (scopeDrift?.status === 'DRIFT_DETECTED') {
        return ['Workspace changed after compile gate; rerun compile-gate before review gate.', ...scopeDrift.violations];
    }
    return [];
}

export interface CompileGateCheck {
    accepted: boolean;
    evidence: CompileGateEvidenceResult;
    scopeDrift: CompileScopeDriftResult | null;
    violations: string[];
}

/** Evidence that is not required is still read and recorded, but it cannot fail the gate. */
export function checkCompileGate(options: {
    repoRoot: string;
    taskId: string | null;
    preflightPath: string;
    preflightHash: string | null;
    compileEvidencePath: string;
    required: boolean;
}): CompileGateCheck {
    const { repoRoot, taskId, required } = options;
    const evidence = getCompileGateEvidence(
        repoRoot,
        taskId,
        options.preflightPath,
        options.preflightHash,
        options.compileEvidencePath
    );
    const passed = evidence.status === 'PASS';
    const scopeDrift = required && passed ? testCompileScopeDrift(repoRoot, evidence) : null;
    return {
        accepted: !required || passed,
        evidence,
        scopeDrift,
        violations: required
            ? [...getCompileGateEvidenceViolations(evidence, taskId), ...getCompileScopeDriftViolations(scopeDrift)]
            : []
    };
}
