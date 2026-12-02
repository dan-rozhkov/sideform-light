# Replay cache, structured MCP results, secret-safe checkpoints

Date: 2026-12-02. Inspired by e2e.com's replay cache, `extract` with a schema and secret handling.

Three independent parts. No backend change, no change to `@sideform/browser-agent`.

## 1. Replay cache for QA runs (ui only)

**Goal.** A QA run (`browse_agent({ qa: true, ... })`) that passed deterministic checks is saved as a recording.
The next identical QA run (a re-run, a scheduled chat, an MCP task) replays the recording with zero model calls.
If the recording no longer matches the page, the live agent takes over and the healed run replaces the recording.

**Scope.** Only QA runs. A non-QA run has no deterministic success signal, and a run that reads values off the page
cannot be answered without the model. QA runs start clean (no seeded cookies), so the recording never depends on the
user's profile.

**Eligible to record.** `qa: true`, final outcome `passed` (after host checks, before or without the judge
downgrading it; a judge downgrade means do not save), at least one deterministic check passed (host `checks` or a
`qa_assert` with `passed`), no `resume`, a trace recorder existed (repro actions come from it).

**Key.** sha-256 of canonical JSON of `{ v: 1, goal, url, setup, checks }` (sorted keys, `undefined` dropped).
Different goal or setup = miss.

**Recording.** Built from the trace recorder's finished trace: `trace.steps[].repro` actions in order, only from steps
with `ok: true`. Kept ops: `goto`, `click`, `fill` (not `secret`), `select`, `press`, `hover`, `back`, `forward`,
`reload`, `viewport`, `expect` (passed only), plus `browse_fill_login` steps as `{ op: "fill_login", label?, submit? }`
(main types the credentials; no secret is stored). A `fill` with `secret: true` or any `gap` op truncates the
recording there and marks it `partial` (replay will hand off at that point). Max 60 actions; more = do not save.
Stored: `{ key, goal, createdAt, lastUsedAt, uses, actions, partial, finalChecks: QaCheck[] }`. Never stored: prompts,
answers, screenshots, DOM, secret text.

**Storage.** ui `localStorage` `pen.browseReplay.v1` (same precedent as the browse action cache), LRU 100 entries,
TTL 30 days. All access in try/catch. Setting `pen.browseReplayEnabled` (absent = on, `"off"` = off) in
Settings > Browser: a switch "Replay passed QA runs without the model" and "Clear recordings (N)".

**Replay.** Before the live loop, after setup is applied, with the same bridge/session the run uses:
- `goto` -> `bridge.open`. `back|forward|reload|press(no locator)|viewport` -> `bridge.act` with that action.
- Locator ops resolve to exactly one element, never a guess:
  - `testid` -> CSS `[data-testid="v"]`, `attr` -> `[<name>="v"]` (`data-test` / `data-qa`), `placeholder`/`alt`/`title` -> attribute CSS, `css`
    -> as is. Uniqueness via `bridge.assert` `{ type: "count", selector, equals: 1 }`; then act with `target: selector`.
  - `role` (+name), `label`, `text` -> fresh `bridge.snapshot()`, match elements by normalized role + label (or label
    only), exactly one match -> act by `{ index, snapshotId }`.
  - 0 or >1 matches, or the action fails -> hand-off.
- `fill_login` -> `bridge.fillLogin({ label, submit })`, `ok: false` -> hand-off.
- `expect` -> `bridge.assert({ checks: [check] })`, fail -> hand-off.
- Waits: before each locator op, poll up to 5 s for the match (like e2e: wait for controls to appear).
- End: run recorded `finalChecks` (and the call's own `checks`). All pass -> result `status: "done"`,
  `qa.outcome: "passed"`, verdict pass with reason "Replayed a recorded passing run", judge skipped,
  `replay: { used: true, steps: N }`, answer states it was replayed with no model calls. Trace still saved if recording
  traces.
- Hand-off: the live agent runs as usual (the same goal and checks). Preferred: continue in the same session from the
  current page, with a note appended to the goal: "A recorded run replayed the first K steps; continue from the current
  page." If that is impractical in `browseAgent.ts`, restart the live run cleanly (re-apply setup). Result carries
  `replay: { used: false, handoff: { step: K, reason } }`. If the live run passes and is eligible, its recording
  replaces the old one ("healed").
- Partial recording: replay the prefix, then hand off at the end of it.

**Off switches.** Setting off, `resume` set, no recorder support (no `assert` / `snapshot` on the bridge).

## 2. Structured result for MCP tasks (app + ui)

`start_task` gains `schema?: object` (a JSON Schema for the final answer). Limits: serialized <= 16 000 chars,
depth <= 20, root must be an object schema with `type` (validated in main `toolInputs.ts` and again in the panel).

- Panel `start`: the launch text becomes `prompt + "\n\n" + instruction`, where the instruction says: when done,
  end the final answer with exactly one fenced ```json block holding a value that matches the JSON Schema below, and
  embeds the schema in a fenced block tagged `json result-schema`. The schema thus lives in the first user message;
  `buildTaskState` re-reads it from there (survives restarts, no new storage).
- `TaskState` gains `resultJson?: unknown` and `resultJsonError?: string` (only when status `done` and a schema exists):
  parse the last ```json block of the final assistant text (fallback: the whole text), validate.
- Validator: small dependency-free JSON Schema subset in ui (`type` incl. arrays of types and `integer`, `properties`,
  `required`, `additionalProperties` (bool or schema), `items`, `enum`, `const`, `minLength`, `maxLength`, `minimum`,
  `maximum`, `minItems`, `maxItems`, `anyOf`, `nullable`-free). Unknown keywords ignored. No ajv: `app://` CSP
  forbids eval.
- Tool description of `start_task` and `get_task` mention `schema` / `resultJson`. CONTRACT.md updated.

## 3. Secrets: checkpoint journal must not keep the saved password

`fillLogin` types the decrypted password with controller `perform`; the package's checkpoint journal records it as a
`type` step and `captureCheckpoint` returns it to the renderer (memory only, but it breaks app rule 1: the password
lives only in main and in one perform call).

Fix in app main: while a journal is active for a controller, `fillLogin` registers the secret values it typed (in a
main-only per-controller set). `captureCheckpoint`'s result is scrubbed before it leaves main: the first fixture step
whose `text` equals a registered secret, and every step after it, are dropped; `complete` becomes `false`, `gap`
becomes `"secret"`, and the summary notes the truncation. The set is cleared on `stopJournal` and journal start.
Pure function + tests; `app/CLAUDE.md` documents the rule.

Not fixed here (package `@sideform/browser-agent`): secret-field heuristics for `token`/`key` names in snapshots and
screenshots; the agent typing a secret it got from the chat is prompt-guarded only.
