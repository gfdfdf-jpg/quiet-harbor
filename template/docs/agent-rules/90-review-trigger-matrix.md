# Review Trigger Matrix Appendix

Primary entry point: selected source-of-truth entrypoint for this workspace.

This appendix is optional reference material for the trigger policy in
`90-skill-catalog.md`. Load it only when you need the specialist-review trigger
semantics. Trigger evaluation stays with preflight. Do not add the appendix to
mandatory `TASK_ENTRY` or `POST_PREFLIGHT` rule-pack loads.

## What Preflight Reads
- Changed file paths, whether each file is new, changed lines and the task title.
- Free text in task notes, the task card or the plan selects no review. To require one, declare it in the notes
  (`Required reviews: api.`, `Reviews: api;` or `API review required.`) or in `required_reviews` of the approved plan.
- A declaration adds reviews and never removes one.
- Assess a follow-up against its own changes. Do not copy the parent's reviews. Add a specialist
  to the follow-up's own Notes when its diff warrants that review.
- Compare the actual diff with the selected reviews before the first launch. Optional suggestions give
  a reason and a file when available. Skip irrelevant suggestions and add any missing enabled type in
  the task row's Notes, for example `Required reviews: api (public contract).` Rerun `next-step`.
- Ordinary documentation, including MDX, can generate suggestions only. If a guide contains a live example,
  check its effect and decide whether to add a specialist. Explicit source and test roles keep their checks.
  Project instructions and protected control files keep their own rules.

## Path Mode
- `FULL_PATH` is default.
- `FAST_PATH` may be selected only by `node garda-agent-orchestrator/bin/garda.js gate classify-change`.
- If any mandatory specialist trigger matches, `FAST_PATH` is disallowed.
- Path roots and regex trigger definitions are loaded from:
  `garda-agent-orchestrator/live/config/paths.json`.

## FAST_PATH Eligibility (UI-only minor runtime change)
All criteria must be true:
- changed files are only under configured `fast_path_roots`
- changed files match configured `fast_path_allowed_regexes`
- no auth/security/payment/token/webhook/service/repository/query/migration/SQL indicators in changed paths
  (`fast_path_sensitive_regexes`)
- changed files count is within preflight limit
- changed line count is within preflight limit

## Always Trigger Code Review
Trigger `$code-review` when changed files include runtime code-like files:
- file is under configured `runtime_roots`
- file matches configured `code_like_regexes`

## Trigger DB Review
Trigger `$db-review` if any changed file matches:
- configured DB trigger regexes (`triggers.db`) from `paths.json`
- plus service logic that changes query shape, transaction boundaries, or write/read routing

## Trigger Security Review
Trigger `$security-review` if changed files include auth, payments, or sensitive security paths:
- configured security trigger regexes (`triggers.security`) from `paths.json`
- service logic that changes authorization checks, token validation, payment authorization, or secret handling
- a security word in changed lines outside tests, including access tokens and session expiry even in a neutral file
- the default rules ignore common pagination, parser and editor names such as `pageToken` and `editorSessions` while still checking other words on the same line

## Trigger Refactor Review
Require a refactor review for explicit structural work, a project-specific refactor rule or a high
rename ratio involving multiple runtime files. A configuration filename, a large diff or a vague
request to simplify something is only a reason to consider the review.

## Optional Specialist Review Triggers
- Optional triggers below become mandatory only when enabled in:
  `garda-agent-orchestrator/live/config/review-capabilities.json`.

### API Review
- Trigger key: `api`
- Trigger conditions:
  - configured API trigger regexes (`triggers.api`) from `paths.json`; names of test files do not count
  - task title names an API, HTTP or REST endpoint, route, request or response schema, webhook or controller
  - the default route rule also recognizes common registrations such as `app.get("/status", status)` in changed source lines
  - a generic callback, handler or request name alone is advisory
  - declare `api` for other changes to a public contract that these rules could miss

### Test Review
- Trigger key: `test`
- Trigger conditions:
  - configured test trigger regexes (`triggers.test`) from `paths.json`
  - assertion and mocking logic updates

### Performance Review
- Trigger key: `performance`
- Trigger conditions:
  - configured performance trigger regexes (`triggers.performance`) from `paths.json`
  - generic search, query and cache names or a large API or database diff are advisory
  - task title names performance, latency, throughput, concurrency or a similar load concern
  - other unbounded operations and hot paths are not detected: declare `performance` for them
- Overlap with DB triggers is intentional when capability is enabled:
  DB review and performance review provide different risk lenses (data integrity vs runtime efficiency).

### Infra Review
- Trigger key: `infra`
- Trigger conditions:
  - container and CI entrypoints including Compose, Containerfile and local GitHub actions
  - configured infra trigger regexes (`triggers.infra`) from `paths.json`

### Dependency Review
- Trigger key: `dependency`
- Trigger conditions:
  - configured dependency trigger regexes (`triggers.dependency`) from `paths.json`
- A proven top-level description-only edit in an existing package.json is advisory under the default rules.
