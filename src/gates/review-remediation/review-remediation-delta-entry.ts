import { isUtf8 } from 'node:buffer';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { lstatFileIdentitySync } from '../../core/file-stat';
import { isPathInsideRoot, normalizePath } from '../shared/helpers';
import {
    getSafeWorktreePathState,
    type SafeWorktreePathState
} from '../workspace/worktree-path-state';
import { buildCapturedLineEvidence, sha256Hex, type SnapshotCapture } from './review-remediation-line-evidence';

export const REVIEW_REMEDIATION_DELTA_MAX_TEXT_BYTES = 1024 * 1024;

export type ReviewRemediationDeltaPathStatus =
    | 'text'
    | 'binary'
    | 'missing'
    | 'symbolic_link'
    | 'unreviewable';

export type ReviewRemediationLineAnalysis =
    | 'available'
    | 'not_text'
    | 'unreviewable'
    | 'content_size_limit_exceeded'
    | 'line_count_limit_exceeded'
    | 'redaction_line_mismatch'
    | 'snapshot_line_budget_exceeded'
    | 'snapshot_byte_budget_exceeded'
    | 'snapshot_file_budget_exceeded';

export interface ReviewRemediationDeltaBaseEntry {
    path: string;
    status: ReviewRemediationDeltaPathStatus;
    mode: number | null;
    content_sha256: string | null;
    link_sha256: string | null;
    line_hashes: string[] | null;
    redacted_lines: string[] | null;
    redacted_lines_sha256: string | null;
    redaction_applied: boolean;
    line_count: number | null;
    line_analysis: ReviewRemediationLineAnalysis;
}

function resolveRepoFile(repoRoot: string, relativeFile: string): string | null {
    const resolvedRoot = path.resolve(repoRoot);
    const resolvedFile = path.resolve(resolvedRoot, relativeFile);
    return isPathInsideRoot(resolvedFile, resolvedRoot) ? resolvedFile : null;
}

/** An entry without line evidence; lineAnalysis says why it was withheld. */
function buildWithheldEntry(
    file: Pick<ReviewRemediationDeltaBaseEntry, 'path' | 'status' | 'mode' | 'content_sha256' | 'link_sha256'>,
    lineAnalysis: Exclude<ReviewRemediationLineAnalysis, 'available'>
): ReviewRemediationDeltaBaseEntry {
    return {
        path: file.path,
        status: file.status,
        mode: file.mode,
        content_sha256: file.content_sha256,
        link_sha256: file.link_sha256,
        line_hashes: null,
        redacted_lines: null,
        redacted_lines_sha256: null,
        redaction_applied: false,
        line_count: null,
        line_analysis: lineAnalysis
    };
}

function sameFileIdentity(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
    return left.dev === right.dev
        && left.ino === right.ino
        && left.mode === right.mode
        && left.size === right.size
        && left.mtimeNs === right.mtimeNs
        && left.ctimeNs === right.ctimeNs;
}

function sameReadablePathState(left: SafeWorktreePathState, right: SafeWorktreePathState): boolean {
    return left.status === right.status
        && left.mode === right.mode
        && left.size === right.size
        && left.link_sha256 === right.link_sha256
        && left.link_target === right.link_target
        && left.target_path === right.target_path
        && left.target_status === right.target_status
        && left.target_mode === right.target_mode
        && left.target_size === right.target_size;
}

function readExactObservedFile(fileDescriptor: number, expectedSize: number): Buffer | null {
    const buffer = Buffer.alloc(expectedSize + 1);
    let offset = 0;
    while (offset < buffer.length) {
        const bytesRead = fs.readSync(fileDescriptor, buffer, offset, buffer.length - offset, offset);
        if (bytesRead === 0) {
            break;
        }
        offset += bytesRead;
    }
    return offset === expectedSize ? buffer.subarray(0, offset) : null;
}

type StableFileRead =
    | { content: Buffer; failure: null }
    | { content: null; failure: 'unreviewable' | 'snapshot_byte_budget_exceeded' | 'content_size_limit_exceeded' };

/** Read the file once and accept its bytes only when neither the file nor its path changed around the read. */
function readStableFileContent(
    repoRoot: string,
    normalizedPath: string,
    resolvedFile: string,
    pathState: SafeWorktreePathState,
    remainingSnapshotBytes: number
): StableFileRead {
    const unreviewable: StableFileRead = { content: null, failure: 'unreviewable' };
    try {
        const repoRealPath = fs.realpathSync(repoRoot);
        const observedRealPath = fs.realpathSync(resolvedFile);
        if (!isPathInsideRoot(observedRealPath, repoRealPath)) {
            return unreviewable;
        }
        const beforeOpen = lstatFileIdentitySync(observedRealPath, { bigint: true });
        if (!beforeOpen.isFile() || beforeOpen.size > BigInt(Number.MAX_SAFE_INTEGER)) {
            return unreviewable;
        }
        const fileSize = Number(beforeOpen.size);
        if (fileSize > remainingSnapshotBytes) {
            return { content: null, failure: 'snapshot_byte_budget_exceeded' };
        }
        if (fileSize > REVIEW_REMEDIATION_DELTA_MAX_TEXT_BYTES) {
            return { content: null, failure: 'content_size_limit_exceeded' };
        }
        const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
        const fileDescriptor = fs.openSync(observedRealPath, openFlags);
        let content: Buffer;
        try {
            const opened = fs.fstatSync(fileDescriptor, { bigint: true });
            if (!opened.isFile() || !sameFileIdentity(beforeOpen, opened)) {
                return unreviewable;
            }
            const observedContent = readExactObservedFile(fileDescriptor, fileSize);
            const afterRead = fs.fstatSync(fileDescriptor, { bigint: true });
            if (!observedContent || !sameFileIdentity(opened, afterRead)) {
                return unreviewable;
            }
            content = observedContent;
        } finally {
            fs.closeSync(fileDescriptor);
        }
        const finalRealPath = fs.realpathSync(resolvedFile);
        const afterPath = lstatFileIdentitySync(observedRealPath, { bigint: true });
        const finalPathState = getSafeWorktreePathState(repoRoot, normalizedPath, {
            includeContentHashes: false,
            distinguishAccessErrors: true
        });
        if (
            finalRealPath !== observedRealPath
            || !sameFileIdentity(beforeOpen, afterPath)
            || !sameReadablePathState(pathState, finalPathState)
        ) {
            return unreviewable;
        }
        return { content, failure: null };
    } catch {
        return unreviewable;
    }
}

export interface BuiltEntry {
    entry: ReviewRemediationDeltaBaseEntry;
    bytes_read: number;
    redacted_bytes?: number;
    /** Lines the release capture charged to the snapshot line budget for this file. */
    charged_lines?: number;
    /** The release capture found this file over the remaining line budget, which ends line evidence for the rest. */
    exhausts_line_budget?: boolean;
}

/** What the release capture charged a file to the snapshot line budget: its evidence lines, or the rest of the budget. */
function releaseLineCharge(
    releaseLineCount: number | null,
    remainingSnapshotLines: number
): { charged_lines: number; exhausts_line_budget: boolean } {
    if (releaseLineCount === null) return { charged_lines: 0, exhausts_line_budget: false };
    return releaseLineCount > remainingSnapshotLines
        ? { charged_lines: 0, exhausts_line_budget: true }
        : { charged_lines: releaseLineCount, exhausts_line_budget: false };
}

function buildReadFileEntry(
    file: Pick<ReviewRemediationDeltaBaseEntry, 'path' | 'mode' | 'link_sha256'> & { symbolicLink: boolean },
    content: Buffer,
    remainingSnapshotLines: number,
    remainingRedactedBytes: number,
    capture: SnapshotCapture
): BuiltEntry {
    const contentSha256 = sha256Hex(content);
    // The line limit bounds diff evidence. A bounded content hash still proves an unchanged file.
    const binary = content.includes(0) || !isUtf8(content);
    const observed = {
        path: file.path,
        status: file.symbolicLink ? 'symbolic_link' : binary ? 'binary' : 'text',
        mode: file.mode,
        content_sha256: contentSha256,
        link_sha256: file.link_sha256
    } as const;
    if (binary || remainingSnapshotLines <= 0) {
        return {
            entry: buildWithheldEntry(observed, binary ? 'not_text' : 'snapshot_line_budget_exceeded'),
            bytes_read: content.length
        };
    }
    const lineResult = buildCapturedLineEvidence(content, capture);
    if (lineResult.failure !== null) {
        return {
            entry: buildWithheldEntry(observed, lineResult.failure),
            bytes_read: content.length,
            ...releaseLineCharge(lineResult.releaseLineCount, remainingSnapshotLines)
        };
    }
    const lineEvidence = lineResult.evidence;
    // New evidence follows the validator's redacted-byte cap. The old digest used only source-byte and line budgets.
    const redactedBytes = Buffer.byteLength(lineEvidence.redactedLines.join(''), 'utf8');
    if (lineEvidence.lineHashes.length > remainingSnapshotLines
        || (capture !== 'legacy' && redactedBytes > remainingRedactedBytes)) {
        return {
            entry: buildWithheldEntry(observed, 'snapshot_line_budget_exceeded'),
            bytes_read: content.length,
            ...releaseLineCharge(lineResult.releaseLineCount, remainingSnapshotLines)
        };
    }
    return { entry: {
        ...observed,
        line_hashes: lineEvidence.lineHashes,
        redacted_lines: lineEvidence.redactedLines,
        redacted_lines_sha256: sha256Hex(lineEvidence.redactedLines.join('')),
        redaction_applied: lineEvidence.redactionApplied,
        line_count: lineEvidence.lineHashes.length,
        line_analysis: 'available'
    }, bytes_read: content.length, redacted_bytes: redactedBytes, charged_lines: lineEvidence.lineHashes.length };
}

export function buildDeltaEntry(
    repoRoot: string,
    relativeFile: string,
    remainingSnapshotLines: number,
    remainingSnapshotBytes: number,
    remainingRedactedBytes: number,
    capture: SnapshotCapture
): BuiltEntry {
    const normalizedPath = normalizePath(relativeFile);
    const resolvedFile = resolveRepoFile(repoRoot, normalizedPath);
    if (!resolvedFile) {
        return { entry: buildWithheldEntry({
            path: normalizedPath, status: 'unreviewable', mode: null, content_sha256: null, link_sha256: null
        }, 'unreviewable'), bytes_read: 0 };
    }
    const pathState = getSafeWorktreePathState(repoRoot, normalizedPath, {
        includeContentHashes: false,
        distinguishAccessErrors: true
    });
    if (pathState.status === 'missing') {
        return { entry: {
            path: normalizedPath,
            status: 'missing',
            mode: null,
            content_sha256: null,
            link_sha256: null,
            line_hashes: [],
            redacted_lines: [],
            redacted_lines_sha256: sha256Hex(''),
            redaction_applied: false,
            line_count: 0,
            line_analysis: 'available'
        }, bytes_read: 0 };
    }
    const symbolicLink = pathState.status === 'symbolic_link';
    const linkSha256 = pathState.link_sha256 || null;
    const observedMode = symbolicLink
        ? (pathState.target_mode ?? pathState.mode ?? null)
        : (pathState.mode ?? null);
    const buildUnreadEntry = (
        status: 'symbolic_link' | 'unreviewable',
        lineAnalysis: Exclude<ReviewRemediationLineAnalysis, 'available'>
    ): BuiltEntry => ({ entry: buildWithheldEntry({
        path: normalizedPath, status, mode: observedMode, content_sha256: null, link_sha256: linkSha256
    }, lineAnalysis), bytes_read: 0 });
    const readableFile = pathState.status === 'file'
        || (pathState.status === 'symbolic_link' && pathState.target_status === 'file');
    if (!readableFile) {
        return buildUnreadEntry(symbolicLink ? 'symbolic_link' : 'unreviewable', 'unreviewable');
    }
    // Historical captures stopped reading here. Reproduce their hashes only during replay.
    if (remainingSnapshotLines <= 0 && capture !== 'current') {
        return buildUnreadEntry('unreviewable', 'snapshot_line_budget_exceeded');
    }
    const read = readStableFileContent(repoRoot, normalizedPath, resolvedFile, pathState, remainingSnapshotBytes);
    if (read.failure !== null) {
        return buildUnreadEntry('unreviewable', read.failure);
    }
    return buildReadFileEntry({ path: normalizedPath, mode: observedMode, link_sha256: linkSha256, symbolicLink },
        read.content, remainingSnapshotLines, remainingRedactedBytes, capture);
}
