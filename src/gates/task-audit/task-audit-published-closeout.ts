import * as fs from 'node:fs';
import { isPlainRecord } from '../../core/records';
import { fileSha256 } from '../shared/helpers';
import { safeReadJson } from './task-audit-summary-collectors';
import { formatFinalCloseoutMarkdown, formatFinalUserReport } from './task-audit-summary-renderers';
import type { TaskAuditEvent } from './task-audit-summary-lifecycle';
import type { FinalCloseoutArtifact } from './task-audit-summary-types';

export interface PublishedCloseoutPaths { json: string; markdown: string; report: string; ledger: string }

/** The closeout published for the latest completion of the task; null when it is damaged, edited or older than that. */
export function readPublishedCloseout(files: PublishedCloseoutPaths, taskId: string,
    events: readonly TaskAuditEvent[]): FinalCloseoutArtifact | null {
    const published = safeReadJson(files.json);
    const accepted = isPlainRecord(published?.implementation_summary) ? published.implementation_summary : {};
    const completion = [...events].reverse().find(event => event.event_type === 'COMPLETION_GATE_PASSED');
    return published?.task_id === taskId && published.status === 'READY' && published.artifact_state === 'MATERIALIZED'
        && [accepted.changed_files_sha256, accepted.scope_content_sha256].every(value => /^[0-9a-f]{64}$/u.test(String(value)))
        && Date.parse(String(published.generated_utc)) >= Date.parse(String(completion?.timestamp_utc))
        && isUnedited(files, taskId, published as unknown as FinalCloseoutArtifact)
        ? published as unknown as FinalCloseoutArtifact : null;
}

/** The task ledger recorded the published bytes; without a ledger the closeout must still agree with its two reports. */
function isUnedited(files: PublishedCloseoutPaths, taskId: string, published: FinalCloseoutArtifact): boolean {
    if (fs.existsSync(files.ledger)) {
        const ledger = safeReadJson(files.ledger);
        const refs = isPlainRecord(ledger?.artifact_refs) ? ledger.artifact_refs : null;
        const recorded = isPlainRecord(refs?.final_closeout_json) ? refs.final_closeout_json.sha256 : null;
        return ledger?.task_id === taskId && !!recorded && recorded === fileSha256(files.json);
    }
    const holds = (file: string, text: string) => fs.existsSync(file) && fs.readFileSync(file, 'utf8') === `${text}\n`;
    return holds(files.markdown, formatFinalCloseoutMarkdown(published)) && holds(files.report, formatFinalUserReport(published));
}
