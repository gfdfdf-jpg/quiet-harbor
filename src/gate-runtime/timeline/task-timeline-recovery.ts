import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { writeFileAtomically } from '../../core/filesystem';
import { isPlainRecord } from '../../core/records';
import { decodeClosedReviewEnvelope, readClosedReviewBytes } from '../review/review-closed-cycle-auth';
import { enclosingAuthentication, HEAD_LIMIT, taskCadenceHeadPath, verifyCadenceHead } from './task-cadence-reader';
import { createTaskEventIntegrityChain, type InspectTaskEventResult, verifyTaskEventIntegrity } from './task-event-integrity-chain';
import { parseTaskTimelineJsonObjectLine } from './task-events-helpers';
import { withFilesystemLock } from './task-events-locking';
import { isTaskHistoryLedgerVerifiedPass } from './task-history-ledger-reader';
import { TASK_TIMELINE_FILE_CREATE_MODE } from './task-timeline-append-authority';

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** True only for the start of one JSON object that ends in the middle, or for zero bytes a power loss left behind. */
export function isUnfinishedAppend(tail: Buffer): boolean {
    let end = tail.length;
    while (end > 0 && tail[end - 1] === 0) end -= 1;
    if (end === 0) return tail.length > 0;
    let text: string;
    try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(tail.subarray(0, end), { stream: true });
    } catch {
        return false;
    }
    if (!text.trimStart().startsWith('{')) return false;
    try {
        JSON.parse(text);
        return false;
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        const position = /\bat position (\d+)\b/u.exec(error.message);
        return error.message === 'Unexpected end of JSON input'
            || (position !== null && Number(position[1]) === text.length);
    }
}

/** Every line is an event of this task and continues one integrity chain that starts at its first event. */
function isCompleteTaskHistory(lines: readonly string[], taskId: string): boolean {
    const chain = createTaskEventIntegrityChain();
    const result: InspectTaskEventResult = {
        source_path: '', status: 'UNKNOWN', events_scanned: 0, matching_events: 0, parse_errors: 0, task_id_mismatches: 0,
        legacy_event_count: 0, integrity_event_count: 0, first_integrity_sequence: null, last_integrity_sequence: null,
        duplicate_event_hashes: [], violations: []
    };
    return lines.every((line, index) => {
        const event = parseTaskTimelineJsonObjectLine(line);
        return event?.task_id === taskId && verifyTaskEventIntegrity(chain, result, event, index + 1) && !result.violations.length;
    });
}

/** The signed head of this task, or null when there is none. `covered` checks the bytes it signed against the start of a history. */
function readSignedHead(timelinePath: string, taskId: string) {
    const headPath = taskCadenceHeadPath(timelinePath, taskId);
    const certificate = readClosedReviewBytes(path.dirname(headPath), headPath, HEAD_LIMIT);
    const authentication = enclosingAuthentication(timelinePath);
    if (!certificate) return { authentication, covered: null };
    return { authentication, covered: (history: Buffer): number => {
        if (!authentication) throw new Error('The signed task history head cannot be verified.');
        const signed = decodeClosedReviewEnvelope(authentication, 'cadence', certificate);
        const length = isPlainRecord(signed) ? Number(signed.timeline_bytes) : NaN;
        if (!(length <= history.length)) throw new Error('The signed task history head covers more than this history.');
        verifyCadenceHead(authentication, taskId, sha256(history.subarray(0, length)), length, certificate);
        return length;
    } };
}

/** The lines of one task in the shared all-tasks log, which receives the same bytes as the task timeline. */
function readSharedTaskLines(timelinePath: string, taskId: string): string[] {
    const taskField = `"task_id":${JSON.stringify(taskId)}`;
    return fs.readFileSync(path.join(path.dirname(timelinePath), 'all-tasks.jsonl'), 'utf8').split('\n')
        .filter(line => line.includes(taskField) && parseTaskTimelineJsonObjectLine(line)?.task_id === taskId);
}

export interface UnfinishedTimelineAppend {
    timelineSha256: string;
    keptBytes: number;
    /** The signed history that still holds the torn event; null when the append was never recorded. */
    signedCopy: Buffer | null;
}

/** The torn last line behind complete, authentic events, or null for any other damage. */
export function findUnfinishedTimelineAppend(timelinePath: string, taskId: string): UnfinishedTimelineAppend | null {
    const content = fs.readFileSync(timelinePath);
    const keptBytes = content.lastIndexOf(0x0A) + 1;
    const kept = content.subarray(0, keptBytes);
    const keptLines = kept.toString('utf8').split('\n').slice(0, -1);
    if (!isUnfinishedAppend(content.subarray(keptBytes)) || !isCompleteTaskHistory(keptLines, taskId)) return null;
    const found = { timelineSha256: sha256(content), keptBytes };
    const signedCopy = readLostTimelineCopy(timelinePath, taskId);
    if (signedCopy && signedCopy.length > keptBytes && signedCopy.subarray(0, keptBytes).equals(kept)) return { ...found, signedCopy };
    try {
        const { authentication, covered } = readSignedHead(timelinePath, taskId);
        if (covered) covered(kept);
        // The head is written after every append once this workspace signs. If it is gone, the shared log must not know more.
        else if (authentication && readSharedTaskLines(timelinePath, taskId).length > keptLines.length) return null;
        return { ...found, signedCopy: null };
    } catch {
        return null;
    }
}

function withTimelineLock(timelinePath: string, taskId: string, change: () => boolean): boolean {
    return withFilesystemLock(path.join(path.dirname(timelinePath), `.${taskId}.lock`), {}, change).result;
}

function writeTimeline(timelinePath: string, history: Buffer): void {
    writeFileAtomically(timelinePath, history);
    fs.chmodSync(timelinePath, TASK_TIMELINE_FILE_CREATE_MODE);
}

/** Keeps the torn bytes beside the timeline, then completes the torn event from the signed copy or removes its rest. */
export function setAsideUnfinishedTimelineAppend(timelinePath: string, taskId: string, expected: UnfinishedTimelineAppend): boolean {
    return withTimelineLock(timelinePath, taskId, () => {
        const current = findUnfinishedTimelineAppend(timelinePath, taskId);
        if (current?.timelineSha256 !== expected.timelineSha256 || !current.signedCopy !== !expected.signedCopy) return false;
        const tail = fs.readFileSync(timelinePath).subarray(current.keptBytes);
        writeFileAtomically(`${timelinePath}.unfinished-${sha256(tail).slice(0, 16)}`, tail);
        if (current.signedCopy) writeTimeline(timelinePath, current.signedCopy);
        else fs.truncateSync(timelinePath, current.keptBytes);
        return true;
    });
}

/** The task's whole history from the shared log. It counts only when the signed head covers exactly these bytes. */
export function readLostTimelineCopy(timelinePath: string, taskId: string): Buffer | null {
    try {
        const { covered } = readSignedHead(timelinePath, taskId);
        if (!covered) return null;
        const lines = readSharedTaskLines(timelinePath, taskId);
        const copy = Buffer.from(lines.join('\n') + '\n', 'utf8');
        return isCompleteTaskHistory(lines, taskId) && covered(copy) === copy.length ? copy : null;
    } catch {
        return null;
    }
}

export function restoreLostTimeline(timelinePath: string, taskId: string, expectedSha256: string): boolean {
    return withTimelineLock(timelinePath, taskId, () => {
        const copy = fs.existsSync(timelinePath) ? null : readLostTimelineCopy(timelinePath, taskId);
        if (!copy || sha256(copy) !== expectedSha256) return false;
        writeTimeline(timelinePath, copy);
        return true;
    });
}

/** A first event must not start a second history while the lost one can still be restored. */
export function assertTimelineNotLost(timelinePath: string, taskId: string): void {
    // Cleanup removes the history of a finished task and keeps its verified ledger instead: that history is not lost.
    if (isTaskHistoryLedgerVerifiedPass(path.resolve(timelinePath, '../../..'), taskId)) return;
    if (readLostTimelineCopy(timelinePath, taskId)) {
        throw new Error(`The history file of task ${taskId} is missing, but its signed copy is still in all-tasks.jsonl. `
            + 'Nothing was recorded. Run next-step for this task: it restores the history, then repeat this step.');
    }
}
