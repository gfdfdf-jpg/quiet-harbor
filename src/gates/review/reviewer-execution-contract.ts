export {
    REVIEWER_FOCUSED_SELF_VALIDATION_TOPIC, REVIEWER_MISSING_FOCUSED_VALIDATION_MARKER,
    REVIEWER_MISSING_FOCUSED_TEST_ACTION, REVIEWER_MISSING_FOCUSED_VALIDATION_ACTION,
    REVIEWER_MISSING_FOCUSED_TEST_MARKER_TEMPLATE, REVIEWER_MISSING_FOCUSED_VALIDATION_MARKER_TEMPLATE,
    buildReviewerFocusedSelfValidationContractLines
} from '../../core/templates';

/**
 * For the launching agent: a reviewer without write access returns its review JSON instead of writing ReviewOutputPath,
 * so a missing output file is not a failed review.
 */
export const REVIEWER_RETURNED_OUTPUT_SAVE_NOTE = 'Read-only reviewers reply with JSON. Save it unchanged to ReviewOutputPath. '
    + 'When no ReviewOutputPath is given, pipe the JSON to the printed record command. '
    + 'If a denied write left neither a file nor a reply, ask the same reviewer conversation for the JSON as a reply without changing permissions. '
    + 'Do not relaunch the reviewer for a missing output file.';

/**
 * For the launching agent: some reviewers cannot run the read-only self-check, so the caller runs it on the returned
 * draft before completing the launch and sends the diagnostics back to the same reviewer.
 */
export const REVIEWER_CALLER_OUTPUT_CHECK_NOTE = 'Before complete-reviewer-launch, check the returned draft yourself: '
    + 'save the reviewer\'s JSON unchanged to ReviewOutputPath (never edit it), then run the read-only '
    + '`record-review-result --check-only ... --review-output-path` command from the launch prompt\'s "Required last step". '
    + 'If it prints diagnostics, send them verbatim to the same reviewer conversation (for example SendMessage, '
    + '`agy -r <conversation_id> -p`, `codex exec resume <thread_id>`, `claude -p --resume <session_id>`, '
    + 'or the provider\'s resume option) and ask for one corrected JSON object that fixes only those diagnostics and keeps its findings. '
    + 'If the provider cannot continue a conversation, send one new message to the same provider and reviewer role '
    + 'with the original launch prompt, the reviewer\'s previous JSON and the diagnostics, asking only for the corrected JSON. '
    + 'Save and check each answer the same way. After at most 2 correction rounds, run complete-reviewer-launch '
    + 'even if the check still fails.';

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
            + 'Fix any diagnostics and repeat until it passes. If commands or the required input are unavailable, leave the check to the launching agent. '
            + 'In either case return the same JSON object as your reply and stop.',
        '- Never invoke Garda navigation, launch, invocation, result recording, receipt, TASK.md, or project-memory commands; record-review-result --check-only is the required read-only exception.',
        '- Never launch a reviewer, subagent, or descendant agent, and never mutate source files, task state, reviewer control evidence, receipts, or other handoff artifacts.',
        '- The launcher/main agent exclusively owns delegation telemetry, result recording, downstream routing, completion, and cleanup after you return your single output.'
    ];
}
