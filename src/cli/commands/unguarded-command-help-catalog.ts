import { PRIMARY_CLI_NAME } from '../../core/constants';
import { formatLocalUiLanguageCliChoices } from '../../reports/ui/ui-i18n';
import { checkUpdateDefinitions, rollbackDefinitions, updateDefinitions } from './cli-constants';
import type { OptionDefinitions } from './cli-parsing';

export type UnguardedCommandHelpName =
    | 'stats'
    | 'task'
    | 'html'
    | 'ui'
    | 'off'
    | 'on'
    | 'uninstall'
    | 'status'
    | 'doctor'
    | 'debug'
    | 'cleanup'
    | 'backup'
    | 'update'
    | 'check-update'
    | 'rollback'
    | 'repair'
    | 'gc'
    | 'clean';

export interface CommandHelpDescriptor {
    readonly summary: string;
    readonly usage: readonly string[];
    readonly examples: readonly string[];
    readonly hints?: readonly string[];
    readonly options?: () => OptionDefinitions;
}

export const UNGUARDED_COMMAND_HELP: Readonly<Record<UnguardedCommandHelpName, CommandHelpDescriptor>> = Object.freeze({
    stats: Object.freeze({
        summary: 'Show token-overhead and runtime analytics per task or across all tasks.',
        usage: Object.freeze([
            `${PRIMARY_CLI_NAME} stats "<task-id>" [--target-root PATH] [--events-root PATH] [--reviews-root PATH] [--json]`,
            `${PRIMARY_CLI_NAME} stats [--task-id "<task-id>"] [--target-root PATH] [--events-root PATH] [--reviews-root PATH] [--json]`,
            `${PRIMARY_CLI_NAME} stats --json`
        ]),
        examples: Object.freeze([
            `${PRIMARY_CLI_NAME} stats`,
            `${PRIMARY_CLI_NAME} stats "<task-id>"`,
            `${PRIMARY_CLI_NAME} stats --task-id "<task-id>"`,
            `${PRIMARY_CLI_NAME} stats --json`
        ]),
        hints: Object.freeze([
            'Default mode: stats with no task id prints aggregate task analytics.',
            'Use a positional task id or --task-id for task-specific statistics.'
        ])
    }),
    task: Object.freeze({
        summary: 'Inspect tasks, prepare optional JSON plans and run mechanical lifecycle gates (start, advance, finish) up to the next agent action.',
        usage: Object.freeze([
            `${PRIMARY_CLI_NAME} task "<task-id>" show|archive [--repo-root PATH]`,
            `${PRIMARY_CLI_NAME} task "<task-id>" stats [--target-root PATH] [--events-root PATH] [--reviews-root PATH] [--json]`,
            `${PRIMARY_CLI_NAME} task "<task-id>" events [--repo-root PATH] [--events-root PATH] [--reviews-root PATH] [--include-details] [--as-json]`,
            `${PRIMARY_CLI_NAME} task "<task-id>" start --provider PROVIDER [--routed-to ENTRYPOINT] [--requested-depth N] [--task-summary TEXT] [--planned-changed-file PATH]... [--orchestrator-work] [--workflow-config-work] [--operator-confirmed yes --operator-confirmed-at-utc ISO-8601] [--repo-root PATH] [--as-json]`,
            `${PRIMARY_CLI_NAME} task "<task-id>" advance [--repo-root PATH] [--as-json]`,
            `${PRIMARY_CLI_NAME} task "<task-id>" advance --reviewer-phase started --review-type TYPE --reviewer-identity ID (--provider-invocation-id ID|--controller-invocation-id ID) --attestation-source SOURCE --fork-context false --launch-input-mode MODE --launch-input-sha256 HASH [--launch-input-artifact-path PATH] [--reviewer-provider NAME] [--reviewer-model ID]`,
            `${PRIMARY_CLI_NAME} task "<task-id>" advance --reviewer-phase returned --review-output-path PATH --review-type TYPE --reviewer-identity ID (--provider-invocation-id ID|--controller-invocation-id ID) --attestation-source SOURCE --fork-context false --launch-input-mode MODE --launch-input-sha256 HASH [--launch-input-artifact-path PATH]`,
            `${PRIMARY_CLI_NAME} task "<task-id>" finish [--review-authorship-attestation-json JSON] [--repo-root PATH] [--as-json]`,
            `${PRIMARY_CLI_NAME} task plan list [--missing] [--repo-root PATH]`,
            `${PRIMARY_CLI_NAME} task plan show "<task-id>" [--repo-root PATH]`,
            `${PRIMARY_CLI_NAME} task plan save "<task-id>" --input FILE [--repo-root PATH]`,
            `${PRIMARY_CLI_NAME} task help`
        ]),
        examples: Object.freeze([
            `${PRIMARY_CLI_NAME} task T-006 show`,
            `${PRIMARY_CLI_NAME} task "<task-id>" stats`,
            `${PRIMARY_CLI_NAME} task "<task-id>" events`,
            `${PRIMARY_CLI_NAME} task "<task-id>" events --include-details`,
            `${PRIMARY_CLI_NAME} task "<task-id>" start --provider "Codex"`,
            `${PRIMARY_CLI_NAME} task "<task-id>" advance`
        ]),
        hints: Object.freeze([
            'Show prints one Active Queue row. Archive moves a DONE row to TASK-ARCHIVE.md when requested by the operator.',
            'Stats, events, plan list and plan show are read-only. Plan save changes only the prepared JSON plan, without starting the task.',
            'Requested-plan preparation examples and schema guidance: docs/task-plan-workflow.md in the Garda package. Agents follow canonical orchestration planning instructions; load details only on demand.',
            'Use stats for task metrics and events for the task timeline.',
            'Plan list selects TODO rows with a literal leading [plan] Notes token; --missing selects only absent JSON plans.',
            'Plan show preserves the original JSON text and reports draft, ready, invalid or missing. Reads are bounded to 1 MiB per plan and 4 MiB for TASK.md.',
            'Plan save atomically creates or replaces a validated plan for an existing TODO task with no start evidence or retained lifecycle history. Input paths must stay inside the repository.',
            'Ready (approved) plans require acceptance_criteria, verification_expectations and out_of_scope. Approved means ready for execution, not operator approval. Task entry freezes plan replacement, including after a reset to TODO.',
            'Task entry automatically attaches a ready canonical JSON plan; explicit --plan-path takes precedence. Missing or draft optional plans keep freeform execution; invalid canonical plans are rejected. Re-entry preserves the original attachment.',
            'The events action does not expose --output-path; use the gate command directly when you intentionally need an artifact.',
            'Start enters task mode with only the inputs you pass (provider, scope, approval), then stops at the TASK_ENTRY rules to read. Changed files that are not named as files of the task are left alone and need no question.',
            'Advance asks next-step after every step and runs only steps the navigator marks mechanical (handshake, shell smoke, classification and the quality-checklist scaffolding effects that write the question reference and answers template) through the existing gates. It stops at rule reading, choices, operator approval, failures and anything unclassified, printing the one next action.',
            'Advance can prepare a routed reviewer launch after current validation. Launch the reviewer separately, then pass the started phase inputs to record the launch. After the reviewer returns, pass the returned phase inputs and report path. Implementation, answers, test selection, external reviewer actions, retries and remediation stay agent stops.',
            'A failed step ends with its gate name and the completed prefix; rerunning resumes from persisted evidence. Rerun next-step after a stop or failure for full instructions and artifacts. Follow its recommended composite command when offered, otherwise its single-step command. Individual gates remain available.'
        ])
    }),
    html: Object.freeze({
        summary: 'Write a static read-only HTML report and print its browser link.',
        usage: Object.freeze([
            `${PRIMARY_CLI_NAME} html [--target-root PATH] [--output-path PATH] [--snapshot] [--retain-snapshots N] [--max-detailed-tasks N] [--json]`,
            `${PRIMARY_CLI_NAME} html --output-path "garda-agent-orchestrator/runtime/reports/garda-report.html" --snapshot --retain-snapshots 5`
        ]),
        examples: Object.freeze([
            `${PRIMARY_CLI_NAME} html`,
            `${PRIMARY_CLI_NAME} html --target-root "."`,
            `${PRIMARY_CLI_NAME} html --snapshot --retain-snapshots 5`,
            `${PRIMARY_CLI_NAME} html --max-detailed-tasks 0`,
            `${PRIMARY_CLI_NAME} html --json`
        ]),
        hints: Object.freeze([
            'The report is read-only: it reads TASK.md, workflow config, and existing runtime logs/artifacts.',
            'Default output is garda-agent-orchestrator/runtime/reports/garda-report.html.',
            'Use --snapshot to keep a timestamped copy under runtime/reports/snapshots; --retain-snapshots N keeps the newest N snapshots.',
            'Deep per-task runtime details are lazy for static reports and skipped by default so large histories return promptly; use --max-detailed-tasks N for a heavier snapshot.',
            'Open the printed file URL in a browser; no local server is started.'
        ])
    }),
    ui: Object.freeze({
        summary: 'Start a localhost UI with lazy task-detail loading and optional allow-listed actions.',
        get usage(): readonly string[] {
            return Object.freeze([
                `${PRIMARY_CLI_NAME} ui [--target-root PATH] [--port PORT] [--language ${formatLocalUiLanguageCliChoices()}] [--idle-minutes N] [--idle-warning-seconds N] [--no-idle-shutdown] [--read-only] [--actions]`,
                `${PRIMARY_CLI_NAME} ui --target-root "."`
            ]);
        },
        examples: Object.freeze([
            `${PRIMARY_CLI_NAME} ui`,
            `${PRIMARY_CLI_NAME} ui --target-root "."`,
            `${PRIMARY_CLI_NAME} ui --port 17340`,
            `${PRIMARY_CLI_NAME} ui --language ru`,
            `${PRIMARY_CLI_NAME} ui --idle-minutes 15 --idle-warning-seconds 60`,
            `${PRIMARY_CLI_NAME} ui --no-idle-shutdown`,
            `${PRIMARY_CLI_NAME} ui --actions`
        ]),
        hints: Object.freeze([
            'The UI server binds only to 127.0.0.1 and prints a browser URL.',
            'The process stays in the foreground; stop it with Ctrl+C or the guarded Server Status stop action.',
            'Idle shutdown is server-owned by default: browser activity pings reset the timer, then a warning countdown appears before the process closes.',
            'The UI chrome supports multiple browser-local languages with English fallback; commands, task IDs, config keys, enum values, paths, and raw output stay untranslated.',
            'After shutdown the page cannot launch a replacement server; rerun garda ui --target-root "." from a terminal.',
            'Task details are loaded on demand through read-only local JSON endpoints.',
            'By default the browser cannot run commands, mutate workflow state, or edit settings.',
            '--actions exposes only allow-listed Garda commands with preview, confirmation for mutating actions, and runtime audit events.'
        ])
    }),
    off: Object.freeze({
        summary: 'Hide Garda root agent instruction files without uninstalling the deployed bundle.',
        usage: Object.freeze([
            `${PRIMARY_CLI_NAME} off [--target-root PATH] [--dry-run]`
        ]),
        examples: Object.freeze([
            `${PRIMARY_CLI_NAME} off --dry-run`,
            `${PRIMARY_CLI_NAME} off --target-root "."`
        ]),
        hints: Object.freeze([
            'Moves Garda-owned root agent entrypoints into runtime/switch/off and restores user-owned alternatives from runtime/switch/on.',
            'TASK.md remains visible. The deployed bundle remains installed.',
            'Conflicts fail closed without overwriting user files; run --dry-run first when checking a workspace.'
        ])
    }),
    on: Object.freeze({
        summary: 'Restore Garda root agent instruction files after off mode.',
        usage: Object.freeze([
            `${PRIMARY_CLI_NAME} on [--target-root PATH] [--dry-run]`
        ]),
        examples: Object.freeze([
            `${PRIMARY_CLI_NAME} on --dry-run`,
            `${PRIMARY_CLI_NAME} on --target-root "."`
        ]),
        hints: Object.freeze([
            'Moves user-owned root alternatives into runtime/switch/on and restores Garda-owned files from runtime/switch/off.',
            'Removes the managed .agentignore block created by off mode.',
            'Conflicts fail closed without overwriting user files; run --dry-run first when checking a workspace.'
        ])
    }),
    uninstall: Object.freeze({
        summary: 'Remove the deployed orchestrator while preserving TASK.md by default.',
        usage: Object.freeze([
            `${PRIMARY_CLI_NAME} uninstall [--target-root PATH] [--no-prompt] [--dry-run] [--skip-backups] [--keep-primary-entrypoint yes|no] [--keep-task-file yes|no] [--keep-runtime-artifacts yes|no] [--json]`
        ]),
        examples: Object.freeze([
            `${PRIMARY_CLI_NAME} uninstall --target-root "."`,
            `${PRIMARY_CLI_NAME} uninstall --target-root "." --no-prompt`,
            `${PRIMARY_CLI_NAME} uninstall --target-root "." --no-prompt --keep-task-file no`
        ]),
        hints: Object.freeze([
            'TASK.md is preserved by default, including in --no-prompt mode.',
            '--keep-task-file no is the explicit destructive override that removes the managed queue.',
            'Without --skip-backups, explicit TASK.md removal reports TaskFileRecoveryPath for the exact pre-removal copy.',
            'Combining --keep-task-file no with --skip-backups intentionally removes the managed queue without a recovery copy.'
        ])
    }),
    status: Object.freeze({
        summary: 'Show current project status without changing files.',
        usage: Object.freeze([
            `${PRIMARY_CLI_NAME} status [--target-root PATH] [--bundle-root PATH] [--json]`
        ]),
        examples: Object.freeze([
            `${PRIMARY_CLI_NAME} status`,
            `${PRIMARY_CLI_NAME} status --json`
        ]),
        hints: Object.freeze([
            'Status is read-only and is safe to run before task work.'
        ])
    }),
    doctor: Object.freeze({
        summary: 'Run verify plus manifest validation using existing init answers.',
        usage: Object.freeze([
            `${PRIMARY_CLI_NAME} doctor [--target-root PATH] [--bundle-root PATH] [--json] [--cleanup-stale-locks] [--dry-run]`
        ]),
        examples: Object.freeze([
            `${PRIMARY_CLI_NAME} doctor`,
            `${PRIMARY_CLI_NAME} doctor --cleanup-stale-locks --dry-run`
        ]),
        hints: Object.freeze([
            'Doctor is for diagnostics and validation; use --dry-run when checking cleanup behavior.'
        ])
    }),
    debug: Object.freeze({
        summary: 'Show environment and runtime triage snapshots for bug reports.',
        usage: Object.freeze([
            `${PRIMARY_CLI_NAME} debug env [--target-root PATH] [--json]`
        ]),
        examples: Object.freeze([
            `${PRIMARY_CLI_NAME} debug env`,
            `${PRIMARY_CLI_NAME} debug env --json`
        ]),
        hints: Object.freeze([
            'Default help lists the debug namespace. The currently supported debug subcommand is env.'
        ])
    }),
    cleanup: Object.freeze({
        summary: 'Remove stale runtime artifacts and inspect tiered retention policy.',
        usage: Object.freeze([
            `${PRIMARY_CLI_NAME} cleanup [--target-root PATH] [--dry-run] [--confirm] [--max-age-days N] [--runtime-retention-older-than-days N] [--runtime-retention-keep-latest-tasks N] [--max-backups N] [--max-aggregate-lines N] [--max-metrics-lines N]`,
            `${PRIMARY_CLI_NAME} cleanup policy [show|edit] [--target-root PATH]`,
            `${PRIMARY_CLI_NAME} cleanup batch-task-purge [--target-root PATH] [--runtime-retention-older-than-days N] [--runtime-retention-keep-latest-tasks N] [--include-problematic-tasks] [--dry-run|--confirm] [--json]`,
            `${PRIMARY_CLI_NAME} cleanup task-purge --task-id "<task-id>" [--target-root PATH] [--dry-run|--confirm] [--json]`
        ]),
        examples: Object.freeze([
            `${PRIMARY_CLI_NAME} cleanup --dry-run`,
            `${PRIMARY_CLI_NAME} cleanup policy`,
            `${PRIMARY_CLI_NAME} cleanup policy edit`,
            `${PRIMARY_CLI_NAME} cleanup batch-task-purge --runtime-retention-older-than-days 30 --runtime-retention-keep-latest-tasks 20 --dry-run`,
            `${PRIMARY_CLI_NAME} cleanup task-purge --task-id "<task-id>" --dry-run`
        ]),
        hints: Object.freeze([
            'Use dry-run first when removing runtime artifacts.',
            'Manual runtime cleanup batch purge selects by age or latest count. It requires healthy DONE history with a verified PASS ledger except for stale unqueued tasks. --include-problematic-tasks also admits missing or blocked ledgers, ambiguous histories and stale runtime activity. Current active work and parents with open follow-ups stay protected.',
            'Runtime retention tiers are active evidence, ledger history for healthy DONE tasks, compressed forensic evidence for problem tasks, and confirmed purge.',
            'Clean-success compile/task test raw logs may be omitted at gate time; warnings, failures, and non-clean runs retain raw output.',
            'Working-plan cleanup is limited to runtime/plans/*.md and preserves active task plans.',
            'Task purge removes only runtime artifacts owned by the selected task id and repairs shared aggregates instead of deleting shared files wholesale.',
            'The policy subcommand is the human-facing review-artifact storage policy editor/viewer.'
        ])
    }),
    backup: Object.freeze({
        summary: 'Create manual rollback backup snapshots.',
        usage: Object.freeze([
            `${PRIMARY_CLI_NAME} backup create --confirm [--target-root PATH] [--init-answers-path PATH] [--json]`,
            `${PRIMARY_CLI_NAME} backup create --dry-run [--target-root PATH] [--json]`
        ]),
        examples: Object.freeze([
            `${PRIMARY_CLI_NAME} backup create --dry-run`,
            `${PRIMARY_CLI_NAME} backup create --confirm`
        ]),
        hints: Object.freeze([
            'backup create writes a manual snapshot under runtime/update-rollbacks and includes rollback records for restore.',
            'Mutating backup create requires --confirm; use the live UI with --actions for guarded browser confirmation.'
        ])
    }),
    update: Object.freeze({
        options: () => updateDefinitions,
        summary: 'Check for a newer Garda bundle and apply it to this workspace (npm registry by default).',
        usage: Object.freeze([
            `${PRIMARY_CLI_NAME} update [options]`,
            `${PRIMARY_CLI_NAME} update git [options]`
        ]),
        examples: Object.freeze([
            `${PRIMARY_CLI_NAME} update`,
            `${PRIMARY_CLI_NAME} update --dry-run`,
            `${PRIMARY_CLI_NAME} update --package-spec garda-agent-orchestrator@1.4.4`,
            `${PRIMARY_CLI_NAME} check-update`
        ]),
        hints: Object.freeze([
            'Default mode: update compares the installed bundle with the latest npm release, prints a summary, and applies it after confirmation.',
            'Use --dry-run to preview, or check-update to compare without changing files.',
            'update git needs a ref that commits prebuilt bin/ and dist/ files; the official repository does not, so use plain update for releases.',
            'A pre-update snapshot is saved; rollback restores it.',
            'After an update, run status: new agent-init checkpoints may ask your agent to confirm new settings.'
        ])
    }),
    'check-update': Object.freeze({
        options: () => checkUpdateDefinitions,
        summary: 'Compare the installed bundle with a newer npm package or local source without changing files.',
        usage: Object.freeze([
            `${PRIMARY_CLI_NAME} check-update [options]`,
            `${PRIMARY_CLI_NAME} check-update --apply [--no-prompt] [--dry-run]`
        ]),
        examples: Object.freeze([
            `${PRIMARY_CLI_NAME} check-update`,
            `${PRIMARY_CLI_NAME} check-update --package-spec garda-agent-orchestrator@latest`
        ]),
        hints: Object.freeze([
            'Default mode: check-update is read-only; --apply behaves like update.'
        ])
    }),
    rollback: Object.freeze({
        options: () => rollbackDefinitions,
        summary: 'Restore the latest pre-update snapshot or move the workspace to a specific Garda version.',
        usage: Object.freeze([
            `${PRIMARY_CLI_NAME} rollback [options]`,
            `${PRIMARY_CLI_NAME} rollback --to-version VERSION [--package-spec SPEC] [--source-path PATH]`
        ]),
        examples: Object.freeze([
            `${PRIMARY_CLI_NAME} rollback --dry-run`,
            `${PRIMARY_CLI_NAME} rollback --to-version 1.4.3`
        ]),
        hints: Object.freeze([
            'Without --to-version, rollback restores the latest saved pre-update snapshot.',
            'With --to-version, rollback acquires that version, syncs the bundle, and re-materializes the workspace.',
            'Snapshots created before rollback metadata persistence cannot be restored automatically.'
        ])
    }),
    repair: Object.freeze({
        summary: 'Inspect and repair runtime indexes, task timelines, protected manifests, and stale lock state.',
        usage: Object.freeze([
            `${PRIMARY_CLI_NAME} repair [inspect] [--target-root PATH] [--json]`,
            `${PRIMARY_CLI_NAME} repair rebuild-indexes [--target-root PATH] [--confirm] [--json]`,
            `${PRIMARY_CLI_NAME} repair protected-manifest [--target-root PATH] [--confirm] [--json]`,
            `${PRIMARY_CLI_NAME} repair locks [--target-root PATH] [--cleanup-stale] [--confirm] [--json]`,
            `${PRIMARY_CLI_NAME} repair catalog health [--target-root PATH] [--json]`,
            `${PRIMARY_CLI_NAME} repair catalog drift [--target-root PATH] [--json]`,
            `${PRIMARY_CLI_NAME} repair catalog repair [--target-root PATH] [--confirm] [--json]`,
            `${PRIMARY_CLI_NAME} repair catalog rebuild [--target-root PATH] [--confirm] [--json]`,
            `${PRIMARY_CLI_NAME} repair task-events migrate-legacy-suffix --task-id ID [--target-root PATH] [--json]`,
            `${PRIMARY_CLI_NAME} repair task-events migrate-legacy-suffix --task-id ID --apply --expected-plan-sha256 HASH [--target-root PATH] [--json]`
        ]),
        examples: Object.freeze([
            `${PRIMARY_CLI_NAME} repair inspect`,
            `${PRIMARY_CLI_NAME} repair rebuild-indexes`,
            `${PRIMARY_CLI_NAME} repair rebuild-indexes --confirm`,
            `${PRIMARY_CLI_NAME} repair locks --cleanup-stale`,
            `${PRIMARY_CLI_NAME} repair protected-manifest --confirm`,
            `${PRIMARY_CLI_NAME} repair catalog health`,
            `${PRIMARY_CLI_NAME} repair catalog drift`,
            `${PRIMARY_CLI_NAME} repair catalog repair --confirm`,
            `${PRIMARY_CLI_NAME} repair catalog rebuild --confirm`,
            `${PRIMARY_CLI_NAME} repair task-events migrate-legacy-suffix --task-id T-123 --json`,
            `${PRIMARY_CLI_NAME} repair task-events migrate-legacy-suffix --task-id T-123 --apply --expected-plan-sha256 HASH --json`
        ]),
        hints: Object.freeze([
            'inspect is read-only and names canonical versus derived runtime state.',
            'rebuild-indexes and protected-manifest are dry-run by default; pass --confirm to write.',
            'locks reports task-event, review-artifact, and completion-finalization locks; cleanup only removes proven-stale task-event/review-artifact locks after --cleanup-stale --confirm.',
            'catalog health and drift are read-only; catalog repair and rebuild are preview-first and require --confirm to write.',
            'task-events migrate-legacy-suffix is read-only by default; apply requires the exact plan hash from a current eligible preview.'
        ])
    }),
    gc: Object.freeze({
        summary: 'Extended cleanup with dry-run default, retention tiers, stale locks, and generated-zone cleanup.',
        usage: Object.freeze([
            `${PRIMARY_CLI_NAME} gc [--target-root PATH] [--category NAME] [--max-age-days N] [--runtime-retention-older-than-days N] [--runtime-retention-keep-latest-tasks N] [--max-aggregate-lines N] [--max-metrics-lines N] [--confirm]`,
            `${PRIMARY_CLI_NAME} clean [--target-root PATH] [--category NAME] [--runtime-retention-older-than-days N] [--runtime-retention-keep-latest-tasks N] [--confirm]`
        ]),
        examples: Object.freeze([
            `${PRIMARY_CLI_NAME} gc`,
            `${PRIMARY_CLI_NAME} gc --category reviews`,
            `${PRIMARY_CLI_NAME} gc --category stale-locks`,
            `${PRIMARY_CLI_NAME} gc --confirm`
        ]),
        hints: Object.freeze([
            'gc is dry-run by default; pass --confirm to apply retention-approved removal or compression.',
            'Manual runtime retention can be limited with --runtime-retention-older-than-days N and --runtime-retention-keep-latest-tasks N.',
            'Healthy DONE task compaction requires verified ledger evidence; problem tasks keep recovery-readable evidence and compress only heavy forensic artifacts.',
            'Full purge is never automatic; use explicit confirmed cleanup after reviewing the dry-run output.',
            'Use --category plans to limit cleanup to retained runtime working-plan files.'
        ])
    }),
    clean: Object.freeze({
        summary: 'Alias for gc extended cleanup.',
        usage: Object.freeze([
            `${PRIMARY_CLI_NAME} clean [--target-root PATH] [--category NAME] [--max-age-days N] [--runtime-retention-older-than-days N] [--runtime-retention-keep-latest-tasks N] [--max-aggregate-lines N] [--max-metrics-lines N] [--confirm]`
        ]),
        examples: Object.freeze([
            `${PRIMARY_CLI_NAME} clean`,
            `${PRIMARY_CLI_NAME} clean --confirm`
        ]),
        hints: Object.freeze([
            'clean is an alias for gc and is dry-run by default unless --confirm is passed.',
            'Manual runtime retention can be limited with --runtime-retention-older-than-days N and --runtime-retention-keep-latest-tasks N.'
        ])
    })
});
