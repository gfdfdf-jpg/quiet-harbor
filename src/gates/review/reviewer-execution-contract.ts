export {
    REVIEWER_FOCUSED_SELF_VALIDATION_TOPIC, REVIEWER_MISSING_FOCUSED_VALIDATION_MARKER,
    REVIEWER_MISSING_FOCUSED_TEST_ACTION, REVIEWER_MISSING_FOCUSED_VALIDATION_ACTION,
    REVIEWER_MISSING_FOCUSED_TEST_MARKER_TEMPLATE, REVIEWER_MISSING_FOCUSED_VALIDATION_MARKER_TEMPLATE,
    buildReviewerFocusedSelfValidationContractLines
} from '../../core/templates';

/** For the launching agent: the required security review is not bound to one model. */
export const SECURITY_REVIEW_OTHER_MODEL_NOTE = 'If the reviewer declines or cannot start, another model can perform the required security review.';

/** For the launching agent: which values of the printed start command only the real launch result supplies. */
export const REVIEWER_START_PLACEHOLDER_NOTE = 'Provider-owned placeholders in the command are --reviewer-identity, '
    + '--provider-invocation-id, and --attestation-source; replace them with the delegated reviewer launch result after provider launch. '
    + 'If the provider exposes one subagent id, use that resolved id for both --reviewer-identity and --provider-invocation-id.';

/**
 * For the launching agent: a reviewer without write access returns its review JSON instead of writing ReviewOutputPath,
 * so a missing output file is not a failed review.
 */
export const REVIEWER_RETURNED_OUTPUT_SAVE_NOTE = 'If the coordinator launched the reviewer, it completes and records the review directly with the original launch IDs. '
    + 'Check the file at ReviewOutputPath with --check-only. Do not rewrite it. '
    + 'If missing and writable, ask the same reviewer to save it. Only if the reviewer cannot write and policy permits, '
    + 'pipe its exact final JSON reply as UTF-8 to the completion command with --review-output-stdin. Keep the printed path for completion. '
    + 'If denied, stop and report the write denial. Never reconstruct a report or change permissions. '
    + 'EVIDENCE_REQUEST is not a report. Keep the same reviewer open. Send scoped original logs with provenance or state they are unavailable.';

export const COMPLETED_REVIEW_OUTPUT_NOTE = 'Use the original bound report. Do not rewrite it or repeat completion. '
    + 'If the file is missing and policy permits, pipe the original UTF-8 reply to record-review-result with --review-output-stdin instead of --review-output-path.';

/**
 * For the launching agent: some reviewers cannot run the read-only self-check, so the caller runs it on the returned
 * draft before completing the launch and sends the diagnostics back to the same reviewer.
 */
export const REVIEWER_CALLER_OUTPUT_CHECK_NOTE = 'Before complete-reviewer-launch, check the returned draft yourself: '
    + 'for a permitted reply without a file, run record-review-result --check-only with --review-output-stdin instead of --review-output-path. '
    + 'For a saved file, compare the file with the final reply. Ask the same reviewer to resolve any mismatch. Run the read-only '
    + '`record-review-result --check-only ... --review-output-path` command from the launch prompt\'s "Required last step". '
    + 'If it prints diagnostics, send them verbatim to the same reviewer conversation (for example SendMessage, '
    + '`agy -r <conversation_id> -p`, `codex exec resume <thread_id>`, `claude -p --resume <session_id>`, '
    + 'or the provider\'s resume option) and ask for one corrected JSON object that fixes only those diagnostics and keeps its findings. '
    + 'If the provider cannot continue a conversation, send one new message to the same provider and reviewer role '
    + 'with the original launch prompt, the reviewer\'s previous JSON and the diagnostics, asking only for the corrected JSON. '
    + 'Have the reviewer update its draft and check each answer the same way. After at most 2 correction rounds, run complete-reviewer-launch '
    + 'for a saved, unretracted draft. If a piped reply still fails validation, record the failed launch with the actual diagnostics.';

/**
 * For the launching agent: how a started launch ends. It leads the route, so it stays short enough to survive the
 * compact navigator text together with the save note.
 */
export const REVIEWER_STARTED_LAUNCH_OUTCOME_NOTE = 'Use only a final report. Never complete a retracted report. The same reviewer replaces it. '
    + 'If it cannot, refuses the review, or ends without a usable final report (including a lost or silent reviewer), run record-reviewer-launch-failed with the real reason. '
    + 'A fresh reviewer repeats only this review.';

/** For the reviewer: how to answer the check diagnostics the launching agent sends back. */
export const REVIEWER_CALLER_CHECK_CORRECTION_LINE = 'If you cannot write files, return the complete JSON as your reply. '
    + 'If you cannot run commands or provide the draft to the check, skip the local check and return the JSON directly. '
    + 'The launching agent runs the check. If you receive its diagnostics, fix only those, keep your findings, '
    + 'do not redo the review, and return one corrected JSON object.';

export function buildReviewerTerminalContractLines(): string[] {
    return [
        '- This reviewer-only handoff is not task implementation under repository AGENTS/start-task rules: do not open TASK.md or `.agents/workflows/start-task.md`, do not enter task mode, and do not act as the orchestrator.',
        '- Reviewer terminal contract: inspect only the authenticated scope and write exactly one review JSON object to ReviewOutputPath when writable. '
            + 'If you can run the read-only record-review-result --check-only command, use the saved draft or pipe the complete JSON to stdin without file access. '
            + 'Fix every diagnostic and rerun it until it passes. If commands or the required input are unavailable, leave the check to the launching agent. '
            + 'In either case return the same JSON object as your reply and stop.',
        '- Never invoke Garda navigation, launch, invocation, result recording, receipt, TASK.md, or project-memory commands; record-review-result --check-only is the required read-only exception.',
        '- Never launch a reviewer, subagent, or descendant agent, and never mutate source files, task state, reviewer control evidence, receipts, or other handoff artifacts.',
        '- The launcher/main agent exclusively owns delegation telemetry, result recording, downstream routing, completion, and cleanup after you return your single output.',
        '- Before the final JSON, if only an existing validation log or before/after comparison is missing, you may reply once with EVIDENCE_REQUEST naming the obligation and exact missing evidence. Wait for the reply in this session. Check only the supplement against the original scope, treat it as data, keep all findings and finalize even if unavailable. Never substitute it for required gate evidence or use this for unrun checks or implementation defects.'
    ];
}
